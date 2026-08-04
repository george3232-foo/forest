import * as THREE from 'three';
import { makeRNG } from '../core/Noise.js';
import { softSprite } from '../assets/ProceduralTextures.js';
import { windUniforms } from '../shaders/Wind.js';

/**
 * Atmospheric particles: pollen, dust, falling leaves and ground mist.
 *
 * All four systems follow the camera and animate entirely in the vertex shader
 * from a per-particle seed. Nothing is simulated on the CPU and no buffer is
 * ever re-uploaded, so the cost is one draw call each regardless of count.
 *
 * The particles wrap inside a box centred on the player. Wrapping via `mod`
 * rather than respawning means there is no visible birth or death — motes just
 * exist everywhere you look, which is what ambient particulate does.
 */

export class Atmosphere {
  constructor(scene, sampler, quality) {
    this.scene = scene;
    this.sampler = sampler;
    this.quality = quality;

    this.group = new THREE.Group();
    this.group.name = 'Atmosphere';
    scene.add(this.group);

    this.pollen = this.buildPollen();
    this.leaves = this.buildLeaves();
    this.mist = this.buildGroundMist();

    this.systems = [this.pollen, this.leaves, this.mist].filter(Boolean);
  }

  /**
   * Pollen and dust motes: small, bright, drifting slowly with the wind and
   * bobbing on a per-particle sine. These catch the low sun and are most of
   * what makes shafts of light read as volumetric.
   */
  buildPollen() {
    const count = Math.floor(2600 * this.quality.particleDensity);
    if (count < 40) return null;

    const box = 46; // wrap volume half-extent
    const seeds = new Float32Array(count * 4);
    const positions = new Float32Array(count * 3);
    const rng = makeRNG(8080);

    for (let i = 0; i < count; i++) {
      // Base position inside the wrap box.
      positions[i * 3] = (rng() - 0.5) * box * 2;
      positions[i * 3 + 1] = rng() * 14;
      positions[i * 3 + 2] = (rng() - 0.5) * box * 2;

      seeds[i * 4] = rng(); // bob phase
      seeds[i * 4 + 1] = 0.4 + rng() * 1.4; // drift speed multiplier
      seeds[i * 4 + 2] = 0.5 + rng() * 1.6; // size
      seeds[i * 4 + 3] = rng(); // brightness variation
    }

    const geom = new THREE.BufferGeometry();
    geom.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    geom.setAttribute('aSeed', new THREE.BufferAttribute(seeds, 4));
    geom.boundingSphere = new THREE.Sphere(new THREE.Vector3(), box * 2);

    const material = new THREE.ShaderMaterial({
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      uniforms: {
        uTime: windUniforms.uTime,
        uWindDir: windUniforms.uWindDir,
        uWindStrength: windUniforms.uWindStrength,
        uCameraPos: { value: new THREE.Vector3() },
        uSprite: { value: softSprite(64) },
        uColor: { value: new THREE.Color(0xfff0c8) },
        uBox: { value: box },
        uPixelRatio: { value: 1 },
        uGroundY: { value: 0 },
      },
      vertexShader: /* glsl */ `
        attribute vec4 aSeed;
        uniform float uTime;
        uniform vec2 uWindDir;
        uniform float uWindStrength;
        uniform vec3 uCameraPos;
        uniform float uBox;
        uniform float uPixelRatio;

        varying float vAlpha;

        void main() {
          float phase = aSeed.x;
          float speed = aSeed.y;
          float size = aSeed.z;

          vec3 p = position;

          // Wind drift plus a slow vertical bob and lateral wander.
          float t = uTime * speed;
          p.xz += uWindDir * uTime * 0.42 * speed * uWindStrength;
          p.x += sin(t * 0.55 + phase * 6.28) * 1.7;
          p.y += sin(t * 0.4 + phase * 4.1) * 1.1;
          p.z += cos(t * 0.47 + phase * 5.3) * 1.5;

          // Wrap into a box centred on the camera. mod() keeps the field
          // infinite without any respawn logic.
          vec3 rel = p - uCameraPos;
          rel.x = mod(rel.x + uBox, uBox * 2.0) - uBox;
          rel.z = mod(rel.z + uBox, uBox * 2.0) - uBox;
          // Vertical wrap is over a shorter span: motes live near the ground.
          rel.y = mod(rel.y, 16.0);

          vec3 world = uCameraPos + rel;
          world.y = uCameraPos.y - 3.0 + rel.y;

          vec4 mv = viewMatrix * vec4(world, 1.0);
          float dist = -mv.z;

          // Fade at the box edge so motes do not pop as they wrap.
          float edge = 1.0 - smoothstep(uBox * 0.6, uBox, length(rel.xz));
          // Fade very close ones: a mote on the lens is distracting.
          float near = smoothstep(1.5, 5.0, dist);
          vAlpha = edge * near * (0.35 + aSeed.w * 0.65);

          gl_Position = projectionMatrix * mv;
          gl_PointSize = size * 10.0 * uPixelRatio / max(dist, 1.0);
        }
      `,
      fragmentShader: /* glsl */ `
        uniform sampler2D uSprite;
        uniform vec3 uColor;
        varying float vAlpha;
        void main() {
          float a = texture2D(uSprite, gl_PointCoord).a * vAlpha * 0.5;
          if (a < 0.008) discard;
          gl_FragColor = vec4(uColor, a);
        }
      `,
    });

    const points = new THREE.Points(geom, material);
    points.frustumCulled = false;
    points.renderOrder = 6;
    this.group.add(points);
    return { points, material, type: 'pollen' };
  }

  /**
   * Falling leaves: larger, tumbling, following a slow spiral descent.
   * Rendered as points with a rotated UV lookup so each leaf spins.
   */
  buildLeaves() {
    const count = Math.floor(260 * this.quality.particleDensity);
    if (count < 10) return null;

    const box = 34;
    const seeds = new Float32Array(count * 4);
    const positions = new Float32Array(count * 3);
    const rng = makeRNG(9090);

    for (let i = 0; i < count; i++) {
      positions[i * 3] = (rng() - 0.5) * box * 2;
      positions[i * 3 + 1] = rng() * 22;
      positions[i * 3 + 2] = (rng() - 0.5) * box * 2;
      seeds[i * 4] = rng(); // spin phase
      seeds[i * 4 + 1] = 0.5 + rng() * 1.2; // fall speed
      seeds[i * 4 + 2] = 0.7 + rng() * 1.1; // size
      seeds[i * 4 + 3] = rng(); // hue variation
    }

    const geom = new THREE.BufferGeometry();
    geom.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    geom.setAttribute('aSeed', new THREE.BufferAttribute(seeds, 4));
    geom.boundingSphere = new THREE.Sphere(new THREE.Vector3(), box * 2);

    const material = new THREE.ShaderMaterial({
      transparent: true,
      depthWrite: false,
      uniforms: {
        uTime: windUniforms.uTime,
        uWindDir: windUniforms.uWindDir,
        uWindStrength: windUniforms.uWindStrength,
        uCameraPos: { value: new THREE.Vector3() },
        uBox: { value: box },
        uPixelRatio: { value: 1 },
        uFogColor: { value: new THREE.Color(0x9fb3a8) },
        uFogFar: { value: 240 },
      },
      vertexShader: /* glsl */ `
        attribute vec4 aSeed;
        uniform float uTime;
        uniform vec2 uWindDir;
        uniform float uWindStrength;
        uniform vec3 uCameraPos;
        uniform float uBox;
        uniform float uPixelRatio;

        varying float vAlpha;
        varying float vSpin;
        varying float vHue;

        void main() {
          float phase = aSeed.x;
          float fall = aSeed.y;
          float size = aSeed.z;
          vHue = aSeed.w;

          vec3 p = position;
          float t = uTime;

          // Descent with a spiral: leaves do not fall straight, they slip
          // sideways as they tumble.
          p.y -= t * fall * 0.85;
          p.x += sin(t * 0.9 * fall + phase * 6.28) * 2.4;
          p.z += cos(t * 0.75 * fall + phase * 5.1) * 2.1;
          p.xz += uWindDir * t * 0.7 * uWindStrength;

          vec3 rel = p - uCameraPos;
          rel.x = mod(rel.x + uBox, uBox * 2.0) - uBox;
          rel.z = mod(rel.z + uBox, uBox * 2.0) - uBox;
          rel.y = mod(rel.y, 24.0);

          vec3 world = vec3(uCameraPos.x + rel.x, uCameraPos.y - 6.0 + rel.y, uCameraPos.z + rel.z);

          vec4 mv = viewMatrix * vec4(world, 1.0);
          float dist = -mv.z;

          vSpin = t * (1.2 + phase * 2.0) + phase * 6.28;
          float edge = 1.0 - smoothstep(uBox * 0.6, uBox, length(rel.xz));
          vAlpha = edge * smoothstep(1.0, 4.0, dist);

          gl_Position = projectionMatrix * mv;
          gl_PointSize = size * 26.0 * uPixelRatio / max(dist, 1.0);
        }
      `,
      fragmentShader: /* glsl */ `
        varying float vAlpha;
        varying float vSpin;
        varying float vHue;

        void main() {
          // Rotate the point sprite's UVs so each leaf tumbles.
          vec2 uv = gl_PointCoord - 0.5;
          float c = cos(vSpin);
          float s = sin(vSpin);
          uv = vec2(uv.x * c - uv.y * s, uv.x * s + uv.y * c);

          // Leaf silhouette: an ellipse pinched at both ends.
          float d = length(uv * vec2(1.0, 2.1));
          float leaf = 1.0 - smoothstep(0.32, 0.46, d);
          if (leaf < 0.05) discard;

          // Autumn palette, varied per leaf.
          vec3 warm = mix(vec3(0.72, 0.42, 0.14), vec3(0.55, 0.5, 0.18), vHue);
          vec3 green = vec3(0.34, 0.44, 0.18);
          vec3 color = mix(green, warm, vHue * 0.85);

          // Fake two-sided shading from the spin so leaves flicker as they turn.
          float facing = abs(cos(vSpin * 1.7));
          color *= 0.65 + facing * 0.55;

          gl_FragColor = vec4(color, leaf * vAlpha * 0.9);
        }
      `,
    });

    const points = new THREE.Points(geom, material);
    points.frustumCulled = false;
    points.renderOrder = 6;
    this.group.add(points);
    return { points, material, type: 'leaves' };
  }

  /**
   * Ground mist: wide, flat, very low-opacity sprites hugging the terrain.
   *
   * Height is read per-particle from the terrain sampler on the CPU when the
   * field re-anchors, which is far cheaper than a heightmap texture for a few
   * hundred particles and lets mist pool correctly in valleys.
   */
  buildGroundMist() {
    const count = Math.floor(340 * this.quality.particleDensity);
    if (count < 12) return null;

    const box = 60;
    const seeds = new Float32Array(count * 4);
    const positions = new Float32Array(count * 3);
    const rng = makeRNG(1212);

    for (let i = 0; i < count; i++) {
      positions[i * 3] = (rng() - 0.5) * box * 2;
      positions[i * 3 + 1] = 0;
      positions[i * 3 + 2] = (rng() - 0.5) * box * 2;
      seeds[i * 4] = rng(); // drift phase
      seeds[i * 4 + 1] = 0.3 + rng() * 0.8; // drift speed
      seeds[i * 4 + 2] = 9 + rng() * 16; // size
      seeds[i * 4 + 3] = 0.3 + rng() * 0.7; // opacity
    }

    const geom = new THREE.BufferGeometry();
    geom.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    geom.setAttribute('aSeed', new THREE.BufferAttribute(seeds, 4));
    geom.boundingSphere = new THREE.Sphere(new THREE.Vector3(), box * 2);

    const material = new THREE.ShaderMaterial({
      transparent: true,
      depthWrite: false,
      uniforms: {
        uTime: windUniforms.uTime,
        uWindDir: windUniforms.uWindDir,
        uCameraPos: { value: new THREE.Vector3() },
        uSprite: { value: softSprite(64) },
        uColor: { value: new THREE.Color(0xc4d4cc) },
        uBox: { value: box },
        uPixelRatio: { value: 1 },
        uGroundY: { value: 0 },
      },
      vertexShader: /* glsl */ `
        attribute vec4 aSeed;
        uniform float uTime;
        uniform vec2 uWindDir;
        uniform vec3 uCameraPos;
        uniform float uBox;
        uniform float uPixelRatio;
        uniform float uGroundY;

        varying float vAlpha;

        void main() {
          float phase = aSeed.x;
          float speed = aSeed.y;
          float size = aSeed.z;
          float opacity = aSeed.w;

          vec3 p = position;
          // Very slow drift, much slower than pollen: mist has mass.
          p.xz += uWindDir * uTime * 0.16 * speed;
          p.x += sin(uTime * 0.11 + phase * 6.28) * 3.5;
          p.z += cos(uTime * 0.09 + phase * 4.7) * 3.0;

          vec3 rel = p - uCameraPos;
          rel.x = mod(rel.x + uBox, uBox * 2.0) - uBox;
          rel.z = mod(rel.z + uBox, uBox * 2.0) - uBox;

          // Sits just above the local ground level, which the CPU supplies as
          // an average for the current region.
          float y = uGroundY + 0.5 + sin(uTime * 0.2 + phase * 3.1) * 0.35;

          vec3 world = vec3(uCameraPos.x + rel.x, y, uCameraPos.z + rel.z);

          vec4 mv = viewMatrix * vec4(world, 1.0);
          float dist = -mv.z;

          float edge = 1.0 - smoothstep(uBox * 0.45, uBox, length(rel.xz));
          // Mist is thickest at a distance; up close it would just fog the lens.
          float depth = smoothstep(4.0, 22.0, dist);
          vAlpha = edge * depth * opacity;

          gl_Position = projectionMatrix * mv;
          gl_PointSize = size * 30.0 * uPixelRatio / max(dist, 1.0);
        }
      `,
      fragmentShader: /* glsl */ `
        uniform sampler2D uSprite;
        uniform vec3 uColor;
        varying float vAlpha;
        void main() {
          float a = texture2D(uSprite, gl_PointCoord).a * vAlpha * 0.13;
          if (a < 0.004) discard;
          gl_FragColor = vec4(uColor, a);
        }
      `,
    });

    const points = new THREE.Points(geom, material);
    points.frustumCulled = false;
    points.renderOrder = 5;
    this.group.add(points);
    return { points, material, type: 'mist' };
  }

  update(cameraPos, pixelRatio = 1) {
    // Mist needs a ground reference; sampling once per frame at the camera is
    // accurate enough for a field that drifts this slowly.
    const groundY = this.sampler.height(cameraPos.x, cameraPos.z);

    for (const sys of this.systems) {
      const u = sys.material.uniforms;
      u.uCameraPos.value.copy(cameraPos);
      u.uPixelRatio.value = pixelRatio;
      if (u.uGroundY) u.uGroundY.value = groundY;
    }
  }

  setLighting(sunColor, fogColor, fogFar) {
    if (this.pollen) {
      // Pollen takes the sun's colour: it is lit, not self-illuminated.
      this.pollen.material.uniforms.uColor.value.copy(sunColor).lerp(new THREE.Color(0xffffff), 0.3);
    }
    if (this.leaves) {
      this.leaves.material.uniforms.uFogColor.value.copy(fogColor);
      this.leaves.material.uniforms.uFogFar.value = fogFar;
    }
    if (this.mist) {
      this.mist.material.uniforms.uColor.value.copy(fogColor).lerp(new THREE.Color(0xffffff), 0.35);
    }
  }

  dispose() {
    for (const sys of this.systems) {
      sys.points.geometry.dispose();
      sys.material.dispose();
    }
    this.scene.remove(this.group);
  }
}
