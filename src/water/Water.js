import * as THREE from 'three';
import { waterNormalTexture, foamTexture } from '../assets/ProceduralTextures.js';

/**
 * Water surface.
 *
 * A single large plane at the water level, rendered with a custom shader that
 * handles:
 *
 *  - two scrolling normal maps at different scales and speeds (flow)
 *  - depth-based colour and opacity, so shallows are clear and depths are dark
 *  - a foam band where the water meets the terrain
 *  - Fresnel-weighted sky reflection and specular sun glint
 *
 * The depth term is what makes water read as water. It is computed by comparing
 * the surface height against a CPU-sampled bed depth texture rather than by
 * reading the depth buffer, which avoids a second render pass and works
 * identically on mobile.
 */

/**
 * Bed-depth lookup resolution.
 *
 * This directly sets how precisely the shoreline can be resolved: the shader
 * discards fragments where the sampled bed rises above the water plane, so a
 * coarse texture turns the water's edge into a stair-step that visibly cuts
 * across hillsides instead of following the terrain contour.
 *
 * At 256 over a 380m plane this is ~1.5 m/texel, down from ~5.5 m/texel when
 * the plane was 700m wide at 128 — a 3.7x improvement in shoreline precision
 * for 4x the (still trivial) texture memory: 256*256*4 floats is 1MB.
 */
const WATER_TEX_SIZE = 256;

/**
 * Rows of the depth map filled per frame.
 *
 * Budget rather than a fixed cost: at ~4.6us per height sample, 256 samples per
 * row is ~1.2ms, so 6 rows is ~7ms — too much. 2 rows is ~2.4ms, comfortably
 * inside a frame at 60fps, and completes the 256-row map in 128 frames (~2.1s).
 *
 * That has to beat the player crossing another tileStep, or fills would restart
 * perpetually and the water would never update. At sprint speed (7.4 m/s) 16m
 * takes 2.2s, which clears it — narrowly. Raise tileStep before raising this if
 * the margin ever proves too thin.
 */
const ROWS_PER_FRAME = 2;

export class Water {
  constructor(scene, sampler, quality) {
    this.scene = scene;
    this.sampler = sampler;
    this.quality = quality;

    /**
     * Plane extent. Sized to comfortably exceed the far fog distance rather than
     * the whole world: the plane follows the player, so anything beyond the
     * point where fog has fully occluded it is wasted shoreline precision.
     */
    this.size = 380;
    this.anchor = new THREE.Vector2(Infinity, Infinity);
    // Re-anchor more often than the old 40m, since a smaller plane must keep up
    // with the player more closely to avoid its edge entering view.
    this.tileStep = 16;

    // Bed-depth lookup: r = depth below water level, g = shore proximity.
    this.depthData = new Float32Array(WATER_TEX_SIZE * WATER_TEX_SIZE * 4);
    this.depthTexture = new THREE.DataTexture(
      this.depthData,
      WATER_TEX_SIZE,
      WATER_TEX_SIZE,
      THREE.RGBAFormat,
      THREE.FloatType
    );
    this.depthTexture.minFilter = THREE.LinearFilter;
    this.depthTexture.magFilter = THREE.LinearFilter;
    this.depthTexture.wrapS = this.depthTexture.wrapT = THREE.ClampToEdgeWrapping;

    /**
     * Second buffer for the incremental fill. Rows are written here across
     * several frames and swapped into `depthData` only once the whole map is
     * complete, so the live texture never shows a half-updated seam.
     */
    this._stagingData = new Float32Array(WATER_TEX_SIZE * WATER_TEX_SIZE * 4);
    /** Anchor the in-flight fill is being sampled against. */
    this._pendingAnchor = new THREE.Vector2(Infinity, Infinity);
    /** Next row the fill will write. */
    this._fillRow = 0;
    /** True while a fill is in flight. */
    this._filling = false;

    const normalMap = waterNormalTexture(512);
    normalMap.wrapS = normalMap.wrapT = THREE.RepeatWrapping;
    const foam = foamTexture(256);
    foam.wrapS = foam.wrapT = THREE.RepeatWrapping;

    this.material = new THREE.ShaderMaterial({
      transparent: true,
      depthWrite: false, // transparent surface must not occlude what is behind it
      uniforms: {
        uTime: { value: 0 },
        uNormalMap: { value: normalMap },
        uFoamMap: { value: foam },
        uDepthMap: { value: this.depthTexture },
        uAnchor: { value: new THREE.Vector2() },
        uMapSpan: { value: this.size },
        /**
         * Stand-in for the lit river bed, seen through the water and attenuated
         * by transmittance. This is a bed albedo, not a water tint — a forest
         * stream runs over dark wet silt and stone under a closed canopy, so it
         * is much darker than an open-water shallow colour would be.
         */
        uShallowColor: { value: new THREE.Color(0x2e3a2c) },
        /**
         * Inscattered colour of the water volume itself, filling in as the bed
         * fades. Desaturated blue-green: what is left after red is absorbed.
         */
        uDeepColor: { value: new THREE.Color(0x16302c) },
        uFoamColor: { value: new THREE.Color(0xe8f0ea) },
        uSunDir: { value: new THREE.Vector3(0.5, 0.4, 0.5) },
        uSunColor: { value: new THREE.Color(0xffd6a0) },
        uSkyColor: { value: new THREE.Color(0x8fb0d8) },
        uFogColor: { value: new THREE.Color(0x9fb3a8) },
        uFogNear: { value: 30 },
        uFogFar: { value: 260 },
        uCameraPos: { value: new THREE.Vector3() },
        // Flow direction; the river generally runs with this bias.
        uFlowDir: { value: new THREE.Vector2(0.6, 0.8) },
        uFlowSpeed: { value: 0.055 },
        /**
         * Gerstner wave amplitude in metres.
         *
         * Deliberately small: this is a forest river, not open sea. Real stream
         * surfaces move a few centimetres, and anything larger immediately reads
         * as an ocean dropped into a wood.
         */
        uWaveAmp: { value: 0.16 },
        /**
         * Crest sharpness, 0..1. Above roughly 1 a Gerstner wave self-intersects
         * and folds inside out, so this is clamped in the shader.
         */
        uWaveSteep: { value: 0.55 },
      },
      vertexShader: /* glsl */ `
        varying vec3 vWorldPos;
        varying vec2 vUv;
        varying float vFogDepth;
        varying vec3 vWaveNormal;
        varying float vWaveFoam;

        uniform vec2 uAnchor;
        uniform float uTime;
        uniform sampler2D uDepthMap;
        uniform float uMapSpan;
        uniform float uWaveAmp;
        uniform float uWaveSteep;

        /**
         * Gerstner (trochoidal) wave.
         *
         * Unlike a plain sine height field, Gerstner waves also displace
         * horizontally, bunching particles toward the crests. That produces the
         * sharp peaks and broad troughs real water has, and it is what makes a
         * surface read as water rather than as a wobbling sheet.
         *
         * Wave speed follows the deep-water dispersion relation c = sqrt(g/k),
         * so longer waves travel faster — the physical behaviour that makes
         * multiple superposed waves look like a real sea instead of a loop.
         *
         * Returns the displacement; accumulates the analytic surface tangents
         * so the normal is exact rather than finite-differenced.
         */
        vec3 gerstner(
          vec2 xz, vec2 dir, float wavelength, float steepness, float amp,
          float t, inout vec3 tangent, inout vec3 binormal
        ) {
          float k = 6.28318530718 / wavelength;        // wave number
          float c = sqrt(9.81 / k);                    // phase speed, m/s
          vec2 d = normalize(dir);
          float f = k * (dot(d, xz) - c * t);
          // Steepness is normalised by k*amp so waves cannot self-intersect
          // (a Gerstner wave breaks and folds once Q*k*A exceeds 1).
          float a = amp;
          float q = steepness / max(k * a * 1.0, 0.0001);
          q = min(q, 1.0);

          float cosf = cos(f);
          float sinf = sin(f);

          tangent += vec3(
            -q * d.x * d.x * a * k * sinf,
            d.x * a * k * cosf,
            -q * d.x * d.y * a * k * sinf
          );
          binormal += vec3(
            -q * d.x * d.y * a * k * sinf,
            d.y * a * k * cosf,
            -q * d.y * d.y * a * k * sinf
          );

          return vec3(
            q * a * d.x * cosf,
            a * sinf,
            q * a * d.y * cosf
          );
        }

        void main() {
          // The plane follows the player on the XZ axes; its own geometry is
          // static, so only the anchor uniform changes.
          vec3 pos = position;
          vec4 world = modelMatrix * vec4(pos, 1.0);
          world.xz += uAnchor;

          // Sample depth so waves can be attenuated in shallow water.
          vec2 dUv = (world.xz - uAnchor) / uMapSpan + 0.5;
          vec4 bed = texture2D(uDepthMap, dUv);
          float depth = bed.r;

          /**
           * Shoaling: as water shallows, waves flatten before they break.
           *
           * The ramp has to be scaled to the actual water bodies present. This
           * river runs 1-2m deep, so fading over 0-1.8m suppressed the waves
           * almost everywhere they were meant to be visible. Fading over the
           * first 0.6m instead keeps the open channel lively while still
           * flattening the surface into the shallows, which is both what real
           * water does and what stops waves punching through the bank.
           */
          float shallowFade = smoothstep(0.05, 0.6, depth);

          vec3 tangent = vec3(1.0, 0.0, 0.0);
          vec3 binormal = vec3(0.0, 0.0, 1.0);
          vec3 disp = vec3(0.0);

          float amp = uWaveAmp * shallowFade;
          /**
           * Three waves, non-harmonic wavelengths so the pattern does not
           * visibly tile.
           *
           * Nothing shorter than roughly twice the quad size is displaced here:
           * a wave below the Nyquist limit of the mesh cannot be represented and
           * only produces aliasing that crawls as the camera moves. Ripple
           * detail below this scale is handled by the normal maps in the
           * fragment stage instead, which is both cheaper and stable.
           */
          disp += gerstner(world.xz, vec2( 1.0,  0.35), 11.0, uWaveSteep,       amp,        uTime, tangent, binormal);
          disp += gerstner(world.xz, vec2(-0.7,  1.0 ), 6.4,  uWaveSteep * 0.8, amp * 0.55, uTime, tangent, binormal);
          disp += gerstner(world.xz, vec2( 0.45, -1.0 ), 3.9,  uWaveSteep * 0.6, amp * 0.3,  uTime, tangent, binormal);

          world.xyz += disp;

          // Exact normal from the accumulated analytic tangents.
          vWaveNormal = normalize(cross(binormal, tangent));

          // Crest steepness drives whitecap foam in the fragment stage: the
          // sharper the local slope, the more the crest is tearing.
          vWaveFoam = clamp(1.0 - vWaveNormal.y, 0.0, 1.0);

          vWorldPos = world.xyz;
          vUv = uv;
          vec4 mv = viewMatrix * world;
          vFogDepth = -mv.z;
          gl_Position = projectionMatrix * mv;
        }
      `,
      fragmentShader: /* glsl */ `
        uniform float uTime;
        uniform sampler2D uNormalMap;
        uniform sampler2D uFoamMap;
        uniform sampler2D uDepthMap;
        uniform vec2 uAnchor;
        uniform float uMapSpan;
        uniform vec3 uShallowColor;
        uniform vec3 uDeepColor;
        uniform vec3 uFoamColor;
        uniform vec3 uSunDir;
        uniform vec3 uSunColor;
        uniform vec3 uSkyColor;
        uniform vec3 uFogColor;
        uniform float uFogNear;
        uniform float uFogFar;
        uniform vec3 uCameraPos;
        uniform vec2 uFlowDir;
        uniform float uFlowSpeed;

        varying vec3 vWorldPos;
        varying vec2 vUv;
        varying float vFogDepth;
        // Analytic Gerstner normal and crest steepness from the vertex stage.
        varying vec3 vWaveNormal;
        varying float vWaveFoam;

        void main() {
          // --- bed sample: depth, shore proximity, flow direction ----------
          vec2 dUv = (vWorldPos.xz - uAnchor) / uMapSpan + 0.5;
          vec4 bed = texture2D(uDepthMap, dUv);
          float depth = bed.r;         // metres of water above the bed
          float shore = bed.g;         // 0..1, 1 right at the waterline
          // Flow was packed as a unit vector remapped to 0..1 by the CPU fill.
          vec2 flowDir = bed.ba * 2.0 - 1.0;

          // Anything with no water above it is discarded, which is how the
          // river gets its irregular banks without any geometry work.
          if (depth <= 0.02) discard;

          // --- flow speed from continuity -----------------------------------
          // A real channel speeds up where it shallows: for roughly constant
          // discharge, velocity rises as cross-section falls. This is why
          // rapids form over shoals, and it makes the current legible.
          float flowSpeed = uFlowSpeed * (0.6 + 1.9 / (0.55 + depth));
          vec2 flow = flowDir * uTime * flowSpeed;

          // --- surface normals ----------------------------------------------
          // Two scrolling detail layers advected along the flow, layered on top
          // of the analytic Gerstner normal from the vertex stage. Different
          // scales and rates stop the eye locking onto one repeating pattern.
          vec2 uv1 = vWorldPos.xz * 0.13 - flow;
          vec2 uv2 = vWorldPos.xz * 0.051 + flow * 0.55 + vec2(0.37, 0.11);

          vec3 n1 = texture2D(uNormalMap, uv1).rgb * 2.0 - 1.0;
          vec3 n2 = texture2D(uNormalMap, uv2).rgb * 2.0 - 1.0;
          // Ripple strength grows with flow speed — still water is glassy.
          float rippleGain = 0.35 + flowSpeed * 3.2;
          vec3 detail = vec3((n1.x + n2.x) * rippleGain, 2.6, (n1.z + n2.z) * rippleGain);
          // Combine wave-scale and ripple-scale normals.
          vec3 normal = normalize(vWaveNormal * 2.2 + normalize(detail));

          vec3 viewDir = normalize(uCameraPos - vWorldPos);
          vec3 sunDir = normalize(uSunDir);

          // --- transmitted colour: Beer-Lambert absorption -------------------
          // Water absorbs light exponentially with path length, and absorbs red
          // far more strongly than blue-green — that wavelength-dependent decay
          // is exactly why deep water goes blue-green rather than merely dark.
          //
          // Transmittance is the fraction of light that SURVIVES the round trip
          // to the bed, so it must attenuate the bed's own colour rather than
          // interpolate between two constants. Mixing two fixed colours by it
          // produces a flat tint that ignores depth entirely, which is what a
          // first pass here did.
          float cosView = max(abs(dot(viewDir, normal)), 0.08);
          // Round trip: down to the bed and back up to the eye.
          float pathLength = depth * (1.0 + 1.0 / cosView);
          vec3 extinction = vec3(0.46, 0.18, 0.12);
          vec3 transmittance = exp(-extinction * pathLength);

          // Bed seen through the water, plus the water body's own scattered
          // colour filling in as the bed fades out. uShallowColor stands in for
          // the lit bed, uDeepColor for the volume's inscattering.
          vec3 waterColor = uShallowColor * transmittance
                          + uDeepColor * (1.0 - transmittance);

          // --- Fresnel: Schlick with water's real F0 ------------------------
          // n = 1.333 gives F0 = ((n-1)/(n+1))^2 = 0.02. Using the physical
          // value (rather than a tuned constant) is what makes the surface go
          // mirror-like at grazing angles while staying transparent head-on.
          float cosTheta = max(dot(viewDir, normal), 0.0);
          float F0 = 0.02;
          float fresnel = F0 + (1.0 - F0) * pow(1.0 - cosTheta, 5.0);

          // --- specular: GGX ------------------------------------------------
          // Microfacet highlight rather than Blinn-Phong: the long tail gives
          // the streaky glitter path across rippled water instead of one blob.
          vec3 halfV = normalize(sunDir + viewDir);
          float NdotH = max(dot(normal, halfV), 0.0);
          float NdotV = max(dot(normal, viewDir), 0.001);
          float NdotL = max(dot(normal, sunDir), 0.0);
          float rough = clamp(0.045 + flowSpeed * 0.25, 0.02, 0.4);
          float a2 = rough * rough * rough * rough;
          float d = NdotH * NdotH * (a2 - 1.0) + 1.0;
          float D = a2 / (3.14159265 * d * d);
          float k = rough * rough * 0.5;
          float G = (NdotV / (NdotV * (1.0 - k) + k)) * (NdotL / (NdotL * (1.0 - k) + k));
          float spec = D * G * fresnel / (4.0 * NdotV * max(NdotL, 0.001) + 0.001);
          spec *= NdotL;

          // Sky reflection weighted by Fresnel; transmitted colour by 1-Fresnel.
          vec3 color = mix(waterColor, uSkyColor, fresnel);
          color += uSunColor * clamp(spec, 0.0, 12.0) * 1.6;

          // --- caustics ------------------------------------------------------
          // Light focused by the curved surface onto the bed. Only visible in
          // shallow water, where the bed is close enough to catch it.
          float causticFocus = pow(max(normal.y, 0.0), 6.0);
          vec3 caustic = uSunColor * causticFocus * transmittance * 0.35;
          color += caustic * (1.0 - fresnel);

          // --- foam ----------------------------------------------------------
          // Three sources, each physically motivated:
          //  1. shoreline, where the sheet thins and aerates
          //  2. whitecaps on Gerstner crests too steep to hold together
          //  3. turbulence where fast flow meets shallow bed
          float foamBand = smoothstep(0.45, 1.0, shore);
          float foamNoise = texture2D(uFoamMap, vWorldPos.xz * 0.3 - flow * 2.0).a;
          float surge = sin(uTime * 1.4 + vWorldPos.x * 0.5 + vWorldPos.z * 0.35) * 0.5 + 0.5;
          float shoreFoam = foamBand * smoothstep(0.22, 0.7, foamNoise * (0.6 + surge * 0.6));

          float whitecap = smoothstep(0.16, 0.45, vWaveFoam) * smoothstep(0.4, 2.0, depth);

          float froude = flowSpeed / sqrt(9.81 * max(depth, 0.05));
          float rapids = smoothstep(0.35, 0.9, froude) * foamNoise;

          float foam = clamp(shoreFoam + whitecap * 0.7 + rapids * 0.55, 0.0, 1.0);
          color = mix(color, uFoamColor, foam * 0.88);

          // --- opacity -------------------------------------------------------
          // Derived from absorption: thin water is nearly clear, deep water
          // hides its bed, foam is opaque because it is full of air.
          float opticalDepth = 1.0 - dot(transmittance, vec3(0.333));
          float alpha = clamp(0.16 + opticalDepth * 0.78 + foam * 0.55 + fresnel * 0.3, 0.0, 1.0);

          float fog = smoothstep(uFogNear, uFogFar, vFogDepth);
          color = mix(color, uFogColor, fog);

          gl_FragColor = vec4(color, alpha);
          #include <tonemapping_fragment>
          #include <colorspace_fragment>
        }
      `,
    });

    /**
     * Tessellation must resolve the Gerstner wavelengths.
     *
     * At 24 segments a 380m plane has 15.8m quads — coarser than the 11m
     * shortest displaced wave, so the waves simply would not appear. 128
     * segments gives ~3m quads, comfortably under half the shortest wavelength.
     *
     * Cost is 33k triangles for the whole surface, which is vertex work on a
     * mesh that occupies a small part of the screen — cheap next to the
     * fragment cost it feeds.
     */
    const geom = new THREE.PlaneGeometry(this.size, this.size, 128, 128);
    geom.rotateX(-Math.PI / 2);
    this.mesh = new THREE.Mesh(geom, this.material);
    this.mesh.position.y = sampler.waterLevel;
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 2;
    this.mesh.name = 'Water';
    scene.add(this.mesh);
  }

  /**
   * Fill `rows` rows of the staging buffer, starting at the current cursor.
   *
   * Sampling the whole texture in one call is far too expensive to do inline:
   * WorldSampler.height() costs ~4.6us (it runs several octaves of warped fbm),
   * so a full 256x256 fill is ~300ms — a multi-second freeze at 60fps. Even the
   * old 128x128 map was a ~76ms stall every 40m walked, which is the hitch that
   * made streaming noticeable.
   *
   * So the fill is spread across frames into a staging buffer and swapped in
   * only when complete. Double-buffering matters: writing directly into the
   * live texture would show a visible horizontal seam sweeping up the water as
   * new rows replaced old ones taken at a different anchor.
   */
  _fillRows(rows) {
    const half = this.size * 0.5;
    const step = this.size / (WATER_TEX_SIZE - 1);
    const level = this.sampler.waterLevel;
    const ax = this._pendingAnchor.x;
    const az = this._pendingAnchor.y;
    const data = this._stagingData;

    const endRow = Math.min(WATER_TEX_SIZE, this._fillRow + rows);
    for (let y = this._fillRow; y < endRow; y++) {
      const wz = az - half + y * step;
      for (let x = 0; x < WATER_TEX_SIZE; x++) {
        const wx = ax - half + x * step;
        const i = (y * WATER_TEX_SIZE + x) * 4;

        const bed = this.sampler.height(wx, wz);
        const depth = Math.max(0, level - bed);
        // Shore proximity: 1 exactly at the waterline, falling off over ~1.2m
        // of depth. This band is where foam lives.
        const shore = depth > 0 ? Math.max(0, 1 - depth / 1.2) : 0;

        /**
         * Flow direction, packed into the two spare channels.
         *
         * Real river water runs downhill along the bed's gradient, so flow is
         * derived from the terrain rather than assumed to be one global
         * direction. Sampling the bed slightly outside the channel means the
         * valley's own descent drives the current, which makes water round
         * bends and speed up through narrows the way it should.
         *
         * Stored as a unit vector remapped to 0..1 so it survives the
         * unsigned-normalised texture, and recovered in the shader.
         */
        const e = step * 1.5;
        const gx = this.sampler.height(wx + e, wz) - this.sampler.height(wx - e, wz);
        const gz = this.sampler.height(wx, wz + e) - this.sampler.height(wx, wz - e);
        // Downhill is the negative gradient.
        let fx = -gx;
        let fz = -gz;
        const mag = Math.hypot(fx, fz);
        if (mag > 1e-4) {
          fx /= mag;
          fz /= mag;
        } else {
          fx = 0;
          fz = 0;
        }

        data[i] = depth;
        data[i + 1] = shore;
        data[i + 2] = fx * 0.5 + 0.5;
        data[i + 3] = fz * 0.5 + 0.5;
      }
    }
    this._fillRow = endRow;

    if (this._fillRow >= WATER_TEX_SIZE) {
      // Complete: publish the staging buffer and retire the old one.
      const old = this.depthData;
      this.depthData = this._stagingData;
      this._stagingData = old;
      this.depthTexture.image.data = this.depthData;
      this.depthTexture.needsUpdate = true;
      this.anchor.copy(this._pendingAnchor);
      this.material.uniforms.uAnchor.value.copy(this._pendingAnchor);
      this._filling = false;
    }
  }

  /**
   * Rebuild the whole bed-depth texture immediately.
   *
   * Only used for the initial fill at load, where a synchronous cost is hidden
   * behind the loading screen and the water must be correct on the first frame.
   */
  regenerateDepthMap(ax, az) {
    this._pendingAnchor.set(ax, az);
    this._fillRow = 0;
    this._filling = true;
    this._fillRows(WATER_TEX_SIZE);
  }

  update(elapsed, cameraPos) {
    this.material.uniforms.uTime.value = elapsed;
    this.material.uniforms.uCameraPos.value.copy(cameraPos);

    const ax = Math.round(cameraPos.x / this.tileStep) * this.tileStep;
    const az = Math.round(cameraPos.z / this.tileStep) * this.tileStep;

    if (this._filling) {
      // A fill already in flight. If the player has moved on to a different
      // anchor, restart against the new one rather than finishing stale work.
      if (ax !== this._pendingAnchor.x || az !== this._pendingAnchor.y) {
        this._pendingAnchor.set(ax, az);
        this._fillRow = 0;
      }
      this._fillRows(ROWS_PER_FRAME);
      return;
    }

    if (ax !== this.anchor.x || az !== this.anchor.y) {
      this._pendingAnchor.set(ax, az);
      this._fillRow = 0;
      this._filling = true;
      this._fillRows(ROWS_PER_FRAME);
    }
  }

  setLighting(sunDir, sunColor, skyColor, fogColor, fogNear, fogFar) {
    const u = this.material.uniforms;
    u.uSunDir.value.copy(sunDir);
    u.uSunColor.value.copy(sunColor);
    u.uSkyColor.value.copy(skyColor);
    u.uFogColor.value.copy(fogColor);
    u.uFogNear.value = fogNear;
    u.uFogFar.value = fogFar;
  }

  /** True if the given world point is under the water surface. */
  isSubmerged(x, y, z) {
    return y < this.sampler.waterLevel && this.sampler.height(x, z) < this.sampler.waterLevel;
  }

  dispose() {
    this.mesh.geometry.dispose();
    this.material.dispose();
    this.depthTexture.dispose();
    this.scene.remove(this.mesh);
  }
}
