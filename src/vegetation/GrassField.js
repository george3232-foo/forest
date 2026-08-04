import * as THREE from 'three';
import { makeRNG } from '../core/Noise.js';
import { grassBladeTexture } from '../assets/ProceduralTextures.js';
import { windUniforms, WIND_GLSL } from '../shaders/Wind.js';

/**
 * GPU grass field.
 *
 * The whole field is a single InstancedMesh that follows the player. Blade
 * positions are fixed in a local pattern; each frame the field re-anchors to a
 * quantised player position and the vertex shader looks up the terrain height
 * from a heightmap texture. That keeps per-frame CPU work at essentially zero
 * regardless of blade count.
 *
 * The heightmap is regenerated on the CPU only when the player crosses a tile
 * boundary — a few times per minute of walking, not per frame.
 *
 * Blades fade out with distance rather than ending at a hard circle, and the
 * fade is done in the vertex shader by collapsing the blade to zero height so
 * there is no alpha-blend cost.
 */

const HEIGHTMAP_SIZE = 128;

export class GrassField {
  /**
   * @param {THREE.Scene} scene
   * @param {import('../world/WorldSampler.js').WorldSampler} sampler
   * @param {object} quality
   */
  constructor(scene, sampler, quality) {
    this.scene = scene;
    this.sampler = sampler;
    this.quality = quality;

    this.radius = quality.grassRadius;

    /**
     * Blades per square metre.
     *
     * Radius is the performance lever here, not density. Grass cost is
     * dominated by fragment work — how much of the screen is covered by blade
     * pixels — and a smaller radius cuts that directly. Instance count barely
     * registers, since the whole field is one instanced draw call.
     *
     * So density stays high enough for visually continuous ground cover at
     * every tier. Scaling it down as well as the radius compounds the two into
     * bare mud with a few isolated blades, which looks broken rather than
     * merely lower quality.
     */
    const BLADES_PER_SQM = 5.5;
    // Never below the threshold where the ground reads as covered.
    const density = Math.max(2.6, BLADES_PER_SQM * quality.grassDensity);
    this.count = Math.floor(Math.PI * this.radius * this.radius * density);
    this.count = Math.min(this.count, 320000);

    // Re-anchor step. Smaller means smoother following but more heightmap
    // rebuilds; 8m is comfortably below the fade distance so the seam is hidden.
    this.tileStep = 8;
    this.anchor = new THREE.Vector2(Infinity, Infinity);

    this.heightData = new Float32Array(HEIGHTMAP_SIZE * HEIGHTMAP_SIZE * 4);
    this.heightTexture = new THREE.DataTexture(
      this.heightData,
      HEIGHTMAP_SIZE,
      HEIGHTMAP_SIZE,
      THREE.RGBAFormat,
      THREE.FloatType
    );
    this.heightTexture.minFilter = THREE.LinearFilter;
    this.heightTexture.magFilter = THREE.LinearFilter;
    this.heightTexture.wrapS = this.heightTexture.wrapT = THREE.ClampToEdgeWrapping;
    this.heightTexture.needsUpdate = true;

    this.mesh = this.build();
    scene.add(this.mesh);
  }

  build() {
    // A blade is a 3-segment tapered strip. Segments let it curve under wind
    // instead of shearing as a rigid quad.
    const segments = 3;
    const positions = [];
    const uvs = [];
    const indices = [];
    // Forest-floor turf is 6–18cm tall, not knee-high meadow grass. Blades that
    // are too tall read as isolated reeds sticking out of bare soil, because at
    // any believable density they cannot overlap enough to form a mat.
    // Short and wide is what makes ground cover look continuous.
    const bladeHeight = 0.17;
    const bladeWidth = 0.032;

    for (let i = 0; i <= segments; i++) {
      const t = i / segments;
      const y = t * bladeHeight;
      // Taper to a point; the slight curve keeps the tip from looking cut off.
      const w = bladeWidth * (1 - t * 0.85);
      positions.push(-w, y, 0, w, y, 0);
      uvs.push(0, t, 1, t);
    }
    for (let i = 0; i < segments; i++) {
      const a = i * 2;
      indices.push(a, a + 2, a + 1, a + 1, a + 2, a + 3);
    }

    const geom = new THREE.InstancedBufferGeometry();
    geom.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
    geom.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
    geom.setIndex(indices);

    // --- per-instance attributes ---------------------------------------
    const rng = makeRNG(7777);
    const offsets = new Float32Array(this.count * 2);
    const params = new Float32Array(this.count * 4); // scale, yaw, hueShift, phase

    for (let i = 0; i < this.count; i++) {
      // Uniform disc sampling: sqrt on the radius, otherwise blades bunch at
      // the centre and the field looks like a bullseye.
      const a = rng() * Math.PI * 2;
      const r = Math.sqrt(rng()) * this.radius;
      offsets[i * 2] = Math.cos(a) * r;
      offsets[i * 2 + 1] = Math.sin(a) * r;

      params[i * 4] = 0.6 + rng() * 0.6; // height scale
      params[i * 4 + 1] = rng() * Math.PI; // yaw
      params[i * 4 + 2] = rng(); // hue/shade variation
      params[i * 4 + 3] = rng(); // wind phase
    }

    geom.setAttribute('aOffset', new THREE.InstancedBufferAttribute(offsets, 2));
    geom.setAttribute('aParams', new THREE.InstancedBufferAttribute(params, 4));
    geom.instanceCount = this.count;

    // The field never leaves the player, so a fixed generous sphere is correct
    // and skips per-frame bounds recomputation.
    geom.boundingSphere = new THREE.Sphere(new THREE.Vector3(), this.radius * 1.5);

    const material = new THREE.ShaderMaterial({
      uniforms: {
        uTime: windUniforms.uTime,
        uWindDir: windUniforms.uWindDir,
        uWindStrength: windUniforms.uWindStrength,
        uGustScale: windUniforms.uGustScale,
        uGustSpeed: windUniforms.uGustSpeed,
        uAnchor: { value: new THREE.Vector2() },
        uHeightMap: { value: this.heightTexture },
        uHeightMapSize: { value: this.radius * 2.2 },
        uRadius: { value: this.radius },
        uBladeMap: { value: grassBladeTexture(64) },
        uFogColor: { value: new THREE.Color(0x9fb3a8) },
        uFogNear: { value: 30 },
        uFogFar: { value: 260 },
        uSunDir: { value: new THREE.Vector3(0.5, 0.5, 0.5) },
        uSunColor: { value: new THREE.Color(0xffd6a0) },
        uAmbient: { value: new THREE.Color(0x9dbcd4) },
      },
      vertexShader: /* glsl */ `
        attribute vec2 aOffset;
        attribute vec4 aParams;

        uniform vec2 uAnchor;
        uniform sampler2D uHeightMap;
        uniform float uHeightMapSize;
        uniform float uRadius;

        varying vec2 vUv;
        varying float vShade;
        varying float vFogDepth;
        varying vec3 vNormal;
        varying float vAO;

        ${WIND_GLSL}

        void main() {
          vUv = uv;

          float scale = aParams.x;
          float yaw = aParams.y;
          float hue = aParams.z;
          float phase = aParams.w;

          // World position of this blade's root.
          vec2 rootXZ = uAnchor + aOffset;

          // Terrain height sampled from the CPU-generated heightmap. The map
          // covers a square slightly larger than the grass radius.
          vec2 hUv = (aOffset / uHeightMapSize) + 0.5;
          vec4 hSample = texture2D(uHeightMap, hUv);
          float groundY = hSample.r;
          float slope = hSample.g;
          float density = hSample.b;   // 0 where grass should not grow

          // Distance fade: collapse the blade rather than blending it out.
          float dist = length(aOffset);
          float fade = 1.0 - smoothstep(uRadius * 0.72, uRadius, dist);

          // Cull by terrain suitability and steepness.
          float alive = density * fade * (1.0 - smoothstep(0.35, 0.6, slope));
          float h = scale * alive;

          vec3 pos = position;
          pos.y *= h;
          pos.x *= mix(0.6, 1.0, alive);

          // Rotate the blade around its root.
          float c = cos(yaw);
          float s = sin(yaw);
          vec3 rotated = vec3(pos.x * c - pos.z * s, pos.y, pos.x * s + pos.z * c);

          vec3 worldPos = vec3(rootXZ.x + rotated.x, groundY + rotated.y, rootXZ.y + rotated.z);

          // Wind: stiffness is the normalised height along the blade, so the
          // root stays planted and the tip whips.
          float stiff = uv.y;
          worldPos += windOffset(worldPos, phase, stiff, 1.0);

          // Fake normal: blades face outward from their yaw, biased upward so
          // they catch light from above rather than flickering edge-on.
          vNormal = normalize(vec3(sin(yaw) * 0.5, 0.75, cos(yaw) * 0.5));

          // Ambient occlusion down the blade: darker at the base where it sits
          // in the litter. This single term does most of the work of making
          // grass read as volume rather than as stripes.
          vAO = mix(0.35, 1.0, uv.y);
          vShade = hue;

          vec4 mvPosition = viewMatrix * vec4(worldPos, 1.0);
          vFogDepth = -mvPosition.z;
          gl_Position = projectionMatrix * mvPosition;
        }
      `,
      fragmentShader: /* glsl */ `
        uniform sampler2D uBladeMap;
        uniform vec3 uFogColor;
        uniform float uFogNear;
        uniform float uFogFar;
        uniform vec3 uSunDir;
        uniform vec3 uSunColor;
        uniform vec3 uAmbient;

        varying vec2 vUv;
        varying float vShade;
        varying float vFogDepth;
        varying vec3 vNormal;
        varying float vAO;

        void main() {
          vec4 tex = texture2D(uBladeMap, vUv);
          if (tex.a < 0.35) discard;

          vec3 albedo = tex.rgb;
          // Per-blade hue and lightness variation. A monochrome lawn is the
          // fastest way to make grass look synthetic.
          albedo *= mix(vec3(0.72, 0.85, 0.6), vec3(1.15, 1.05, 0.75), vShade);

          vec3 n = normalize(vNormal);
          float ndl = max(dot(n, normalize(uSunDir)), 0.0);

          // Wrapped diffuse: grass is thin enough to transmit light, so a hard
          // terminator looks wrong.
          float wrapped = (ndl + 0.4) / 1.4;

          // Subsurface: blades lit from behind glow at the tips.
          float backlight = pow(max(dot(-n, normalize(uSunDir)), 0.0), 2.0) * vUv.y;

          vec3 color = albedo * (uAmbient * 0.55 + uSunColor * wrapped * 1.15);
          color += uSunColor * backlight * 0.4 * albedo;
          color *= vAO;

          float fog = smoothstep(uFogNear, uFogFar, vFogDepth);
          color = mix(color, uFogColor, fog);

          gl_FragColor = vec4(color, 1.0);
          #include <tonemapping_fragment>
          #include <colorspace_fragment>
        }
      `,
      side: THREE.DoubleSide,
    });

    const mesh = new THREE.Mesh(geom, material);
    mesh.frustumCulled = false; // always centred on the camera
    mesh.name = 'GrassField';
    mesh.renderOrder = 1;
    this.material = material;
    return mesh;
  }

  /**
   * Rebuild the heightmap around a new anchor.
   *
   * Packs height, slope and a suitability mask into RGB so the shader needs one
   * texture fetch instead of three.
   */
  regenerateHeightmap(ax, az) {
    const span = this.radius * 2.2;
    const half = span * 0.5;
    const step = span / (HEIGHTMAP_SIZE - 1);
    const nrm = { x: 0, y: 1, z: 0 };

    for (let y = 0; y < HEIGHTMAP_SIZE; y++) {
      for (let x = 0; x < HEIGHTMAP_SIZE; x++) {
        const wx = ax - half + x * step;
        const wz = az - half + y * step;
        const i = (y * HEIGHTMAP_SIZE + x) * 4;

        const h = this.sampler.height(wx, wz);
        this.sampler.normal(wx, wz, 1.0, nrm);
        const slope = 1 - nrm.y;

        // Suitability: no grass underwater, in the river channel, on rock, or
        // deep under dense canopy. Mirrors the grassTuft scatter rule so the
        // two systems agree about where grass belongs.
        const river = this.sampler.riverField(wx, wz);
        const moisture = this.sampler.moisture(wx, wz);
        const clearing = this.sampler.clearingField(wx, wz);
        let density = 1.0;
        if (h < this.sampler.waterLevel + 0.15) density = 0;
        else if (river < 0.12) density = 0;
        else {
          density = Math.min(1, 0.32 + clearing * 0.75 + moisture * 0.35);
          density *= 1 - Math.min(1, Math.max(0, (slope - 0.3) * 2.2));
        }

        this.heightData[i] = h;
        this.heightData[i + 1] = slope;
        this.heightData[i + 2] = density;
        this.heightData[i + 3] = 1;
      }
    }
    this.heightTexture.needsUpdate = true;
  }

  /** Re-anchor when the player moves far enough. */
  update(cameraPos) {
    const ax = Math.round(cameraPos.x / this.tileStep) * this.tileStep;
    const az = Math.round(cameraPos.z / this.tileStep) * this.tileStep;
    if (ax === this.anchor.x && az === this.anchor.y) return;

    this.anchor.set(ax, az);
    this.material.uniforms.uAnchor.value.set(ax, az);
    this.regenerateHeightmap(ax, az);
  }

  /** Push current sun/fog into the grass shader, which is lit manually. */
  setLighting(sunDir, sunColor, ambientColor, fogColor, fogNear, fogFar) {
    const u = this.material.uniforms;
    u.uSunDir.value.copy(sunDir);
    u.uSunColor.value.copy(sunColor);
    u.uAmbient.value.copy(ambientColor);
    u.uFogColor.value.copy(fogColor);
    u.uFogNear.value = fogNear;
    u.uFogFar.value = fogFar;
  }

  dispose() {
    this.mesh.geometry.dispose();
    this.material.dispose();
    this.heightTexture.dispose();
    this.scene.remove(this.mesh);
  }
}
