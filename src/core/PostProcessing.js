import * as THREE from 'three';
import { EffectComposer } from 'three/examples/jsm/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/examples/jsm/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/examples/jsm/postprocessing/UnrealBloomPass.js';
import { ShaderPass } from 'three/examples/jsm/postprocessing/ShaderPass.js';
import { OutputPass } from 'three/examples/jsm/postprocessing/OutputPass.js';
import { SMAAPass } from 'three/examples/jsm/postprocessing/SMAAPass.js';
import { FXAAPass } from 'three/examples/jsm/postprocessing/FXAAPass.js';
import { GTAOPass } from 'three/examples/jsm/postprocessing/GTAOPass.js';

/**
 * Post-processing chain.
 *
 * Order matters and is deliberate:
 *
 *   render → AO → god rays → bloom → grade+vignette → AA → output
 *
 * AO before bloom so occluded areas do not bloom. God rays before bloom so the
 * shafts pick up glow. Grading before AA so AA works on final-contrast pixels.
 * OutputPass last because it owns tone mapping and colour space conversion.
 *
 * Passes are built according to the quality tier and rebuilt when it changes.
 */

/**
 * Radial god rays. A screen-space blur along the direction away from the sun,
 * masked to bright pixels.
 *
 * True volumetric scattering needs a depth-aware march; at this cost budget the
 * screen-space approximation is close enough that only a side-by-side reveals
 * the difference, and it runs on a phone.
 */
const GodRaysShader = {
  uniforms: {
    tDiffuse: { value: null },
    uSunScreenPos: { value: new THREE.Vector2(0.5, 0.75) },
    uIntensity: { value: 0.42 },
    uDecay: { value: 0.94 },
    uDensity: { value: 0.72 },
    uWeight: { value: 0.32 },
    uSunVisible: { value: 1.0 },
    uSunColor: { value: new THREE.Color(0xffd6a0) },
  },
  vertexShader: /* glsl */ `
    varying vec2 vUv;
    void main() {
      vUv = uv;
      gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
    }
  `,
  fragmentShader: /* glsl */ `
    uniform sampler2D tDiffuse;
    uniform vec2 uSunScreenPos;
    uniform float uIntensity;
    uniform float uDecay;
    uniform float uDensity;
    uniform float uWeight;
    uniform float uSunVisible;
    uniform vec3 uSunColor;
    varying vec2 vUv;

    const int SAMPLES = 24;

    void main() {
      vec4 original = texture2D(tDiffuse, vUv);

      if (uSunVisible < 0.01) {
        gl_FragColor = original;
        return;
      }

      // March from this pixel toward the sun, accumulating brightness with
      // geometric decay.
      vec2 delta = (vUv - uSunScreenPos) * uDensity / float(SAMPLES);
      vec2 coord = vUv;
      float illumination = 1.0;
      vec3 accum = vec3(0.0);

      for (int i = 0; i < SAMPLES; i++) {
        coord -= delta;
        vec2 clamped = clamp(coord, 0.0, 1.0);
        vec3 s = texture2D(tDiffuse, clamped).rgb;
        // Only bright pixels contribute: rays come from gaps in the canopy,
        // not from the whole image.
        float lum = dot(s, vec3(0.299, 0.587, 0.114));
        float mask = smoothstep(0.55, 0.95, lum);
        accum += s * mask * illumination * uWeight;
        illumination *= uDecay;
      }

      accum /= float(SAMPLES);
      // Fade rays toward the screen edge; the effect looks wrong when it hugs
      // the frame border.
      float edgeFade = 1.0 - smoothstep(0.4, 1.1, length(vUv - uSunScreenPos));

      gl_FragColor = vec4(
        original.rgb + accum * uSunColor * uIntensity * uSunVisible * edgeFade,
        original.a
      );
    }
  `,
};

/**
 * Colour grading and vignette.
 *
 * A single pass doing lift/gamma/gain, saturation, a warm-shadow / cool-
 * highlight split-tone, vignette and a very subtle chromatic aberration.
 * Combining them avoids four separate full-screen passes for what is a few
 * arithmetic ops each.
 */
const GradeShader = {
  uniforms: {
    tDiffuse: { value: null },
    uSaturation: { value: 1.06 },
    uContrast: { value: 1.05 },
    uBrightness: { value: 1.0 },
    uVignette: { value: 0.28 },
    uWarmth: { value: 0.06 },
    uAberration: { value: 0.0012 },
    uLift: { value: new THREE.Color(0.012, 0.016, 0.024) },
    uGain: { value: new THREE.Color(1.02, 1.0, 0.96) },
  },
  vertexShader: /* glsl */ `
    varying vec2 vUv;
    void main() {
      vUv = uv;
      gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
    }
  `,
  fragmentShader: /* glsl */ `
    uniform sampler2D tDiffuse;
    uniform float uSaturation;
    uniform float uContrast;
    uniform float uBrightness;
    uniform float uVignette;
    uniform float uWarmth;
    uniform float uAberration;
    uniform vec3 uLift;
    uniform vec3 uGain;
    varying vec2 vUv;

    void main() {
      vec2 center = vUv - 0.5;
      float r2 = dot(center, center);

      // Chromatic aberration: sample the channels at slightly different radii,
      // scaled by distance from centre so the middle stays clean.
      vec2 offset = center * uAberration * r2 * 4.0;
      vec3 color;
      color.r = texture2D(tDiffuse, vUv + offset).r;
      color.g = texture2D(tDiffuse, vUv).g;
      color.b = texture2D(tDiffuse, vUv - offset).b;

      // Lift / gain.
      color = color * uGain + uLift;

      // Contrast around mid grey.
      color = (color - 0.5) * uContrast + 0.5;
      color *= uBrightness;

      // Saturation via luminance.
      float lum = dot(color, vec3(0.2126, 0.7152, 0.0722));
      color = mix(vec3(lum), color, uSaturation);

      // Split tone: warm shadows, cool highlights. This is the single grading
      // move that most reads as "cinematic" on a green-dominant image.
      float shadowMask = 1.0 - smoothstep(0.0, 0.5, lum);
      float highMask = smoothstep(0.5, 1.0, lum);
      color += vec3(uWarmth, uWarmth * 0.45, -uWarmth * 0.5) * shadowMask;
      color += vec3(-uWarmth * 0.3, 0.0, uWarmth * 0.55) * highMask;

      // Vignette, smooth and shallow.
      float vig = 1.0 - uVignette * smoothstep(0.15, 0.78, r2 * 1.6);
      color *= vig;

      gl_FragColor = vec4(max(color, 0.0), 1.0);
    }
  `,
};

export class PostProcessing {
  constructor(renderer, scene, camera, quality) {
    this.renderer = renderer;
    this.scene = scene;
    this.camera = camera;
    this.quality = quality;
    this.composer = null;
    this._sunScreen = new THREE.Vector3();
    this.build();
  }

  build() {
    const q = this.quality;
    const size = new THREE.Vector2();
    this.renderer.getSize(size);

    if (this.composer) this.composer.dispose();

    // Half-float target: bloom and grading need headroom above 1.0, and 8-bit
    // intermediates band visibly in the sky gradient.
    const target = new THREE.WebGLRenderTarget(size.x, size.y, {
      type: THREE.HalfFloatType,
      samples: 0,
    });

    this.composer = new EffectComposer(this.renderer, target);
    this.composer.addPass(new RenderPass(this.scene, this.camera));

    // Null all optional passes so stale references don't linger after rebuild.
    this.gtao = null;
    this.godRays = null;
    this.bloom = null;
    this.smaa = null;

    // --- ambient occlusion --------------------------------------------------
    if (q.ssao) {
      // GTAO over the older SSAOPass: better quality per sample and far less
      // haloing around trunks, which is exactly where AO matters in a forest.
      const gtao = new GTAOPass(this.scene, this.camera, size.x, size.y);
      gtao.output = GTAOPass.OUTPUT.Default;
      // Short radius: the effect wanted here is contact darkening at the base
      // of trunks and rocks, not large-scale shading.
      gtao.updateGtaoMaterial({
        radius: 0.42,
        distanceExponent: 1.6,
        thickness: 0.6,
        scale: 1.1,
        samples: 12,
        screenSpaceRadius: false,
      });
      this.composer.addPass(gtao);
      this.gtao = gtao;
    }

    // --- god rays -----------------------------------------------------------
    if (q.godRays) {
      this.godRays = new ShaderPass(GodRaysShader);
      this.composer.addPass(this.godRays);
    }

    // --- bloom --------------------------------------------------------------
    if (q.bloom) {
      // Low strength, high threshold: only the sky through gaps and specular
      // water should bloom. Anything more and the forest turns to soup.
      this.bloom = new UnrealBloomPass(new THREE.Vector2(size.x, size.y), 0.34, 0.62, 0.82);
      this.composer.addPass(this.bloom);
    }

    // --- grading ------------------------------------------------------------
    this.grade = new ShaderPass(GradeShader);
    if (q.name === 'low') {
      // Aberration is the first thing to go on weak hardware: three texture
      // fetches instead of one, for an effect nobody consciously notices.
      this.grade.uniforms.uAberration.value = 0;
    }
    this.composer.addPass(this.grade);

    // --- anti-aliasing ------------------------------------------------------
    if (q.antialias === 'smaa') {
      this.composer.addPass(new SMAAPass());
    } else if (q.antialias === 'fxaa') {
      this.composer.addPass(new FXAAPass());
    }

    // Tone mapping and sRGB conversion happen here, once, at the end.
    this.composer.addPass(new OutputPass());

    this.setSize(size.x, size.y);
  }

  /**
   * Project the sun into screen space for the god-ray pass and decide whether
   * it is on screen at all.
   */
  updateSun(sunDirection, sunColor) {
    if (!this.godRays) return;

    // A point far along the sun direction from the camera.
    this._sunScreen
      .copy(sunDirection)
      .multiplyScalar(3000)
      .add(this.camera.position)
      .project(this.camera);

    const u = this.godRays.uniforms;
    u.uSunScreenPos.value.set(this._sunScreen.x * 0.5 + 0.5, this._sunScreen.y * 0.5 + 0.5);
    u.uSunColor.value.copy(sunColor);

    // z > 1 means behind the camera. Also fade out as the sun leaves the frame
    // rather than cutting, or the rays snap off.
    const behind = this._sunScreen.z > 1;
    const sx = u.uSunScreenPos.value.x;
    const sy = u.uSunScreenPos.value.y;
    const margin = 0.65;
    const inFrame =
      Math.max(0, 1 - Math.max(0, Math.abs(sx - 0.5) - 0.5) / margin) *
      Math.max(0, 1 - Math.max(0, Math.abs(sy - 0.5) - 0.5) / margin);

    u.uSunVisible.value = behind ? 0 : inFrame;
  }

  setSize(width, height) {
    this.composer.setSize(width, height);
    if (this.bloom) this.bloom.setSize(width, height);
    if (this.gtao) this.gtao.setSize(width, height);
  }

  applyQuality(quality) {
    this.quality = quality;
    this.build();
  }

  render(dt) {
    this.composer.render(dt);
  }

  dispose() {
    this.composer?.dispose();
  }
}
