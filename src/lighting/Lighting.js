import * as THREE from 'three';
import { CONFIG } from '../core/Config.js';

/**
 * Lighting rig.
 *
 * Golden-hour directional sun plus a sky-coloured hemisphere fill, with a
 * gradient sky dome and exponential-squared fog that shares the sky's horizon
 * colour so the two blend seamlessly.
 *
 * The shadow camera follows the player rather than covering the whole world.
 * A single directional light covering a streaming world would need a shadow
 * map the size of the map; instead the frustum is a tight box around the player
 * and slides with them, snapped to texel boundaries so shadows do not crawl.
 */

export class Lighting {
  constructor(scene, quality) {
    this.scene = scene;
    this.quality = quality;

    // --- sun -------------------------------------------------------------
    const elev = THREE.MathUtils.degToRad(CONFIG.sun.elevationDeg);
    const azim = THREE.MathUtils.degToRad(CONFIG.sun.azimuthDeg);
    this.sunDirection = new THREE.Vector3(
      Math.cos(elev) * Math.cos(azim),
      Math.sin(elev),
      Math.cos(elev) * Math.sin(azim)
    ).normalize();

    this.sunColor = new THREE.Color(CONFIG.sun.color);
    this.skyColor = new THREE.Color(CONFIG.world.skyTop);
    this.horizonColor = new THREE.Color(CONFIG.world.skyBottom);
    this.fogColor = new THREE.Color(CONFIG.world.fogColor);

    this.sun = new THREE.DirectionalLight(this.sunColor, CONFIG.sun.intensity);
    this.sun.position.copy(this.sunDirection).multiplyScalar(120);
    this.sun.castShadow = quality.shadows;

    if (quality.shadows) {
      const s = quality.shadowMapSize;
      this.sun.shadow.mapSize.set(s, s);
      // Tight ortho box: quality is a function of area covered per texel, so
      // this is the single most important shadow setting.
      const extent = 68;
      this.sun.shadow.camera.left = -extent;
      this.sun.shadow.camera.right = extent;
      this.sun.shadow.camera.top = extent;
      this.sun.shadow.camera.bottom = -extent;
      this.sun.shadow.camera.near = 1;
      this.sun.shadow.camera.far = 320;
      // Normal bias handles acne on sloped terrain far better than a constant
      // bias, which either shows acne on slopes or peter-pans on flats.
      this.sun.shadow.bias = -0.0006;
      this.sun.shadow.normalBias = 0.9;
      this.sun.shadow.blurSamples = 12;
      this.shadowExtent = extent;
      this.shadowTexelSize = (extent * 2) / s;
    }

    this.sunTarget = new THREE.Object3D();
    scene.add(this.sunTarget);
    this.sun.target = this.sunTarget;
    scene.add(this.sun);

    // --- ambient / bounce -------------------------------------------------
    // Hemisphere light stands in for sky bounce (cool from above) and ground
    // bounce (warm from below). Cheap, and it keeps shadowed foliage readable.
    this.hemi = new THREE.HemisphereLight(
      new THREE.Color(CONFIG.sun.ambientColor),
      new THREE.Color(0x4a4030),
      CONFIG.sun.ambientIntensity
    );
    scene.add(this.hemi);

    // Very low ambient floor so nothing is ever pure black.
    this.ambient = new THREE.AmbientLight(new THREE.Color(0x6a7a80), 0.18);
    scene.add(this.ambient);

    this.buildSky();

    // --- fog ---------------------------------------------------------------
    // FogExp2 rather than linear: the density falloff matches how aerial
    // perspective actually behaves, and it hides the streaming boundary.
    this.fogDensity = 0.0042;
    scene.fog = new THREE.FogExp2(this.fogColor, this.fogDensity);
    // Linear equivalents for the hand-lit custom shaders (grass, water).
    this.fogNear = 25;
    this.fogFar = 240;

    this._tmp = new THREE.Vector3();
  }

  /**
   * Gradient sky dome.
   *
   * A shader sphere rather than an HDRI: no download, and the gradient can be
   * driven by the same sun direction that lights the scene, so the sun glow
   * always sits in the right place.
   */
  buildSky() {
    const geom = new THREE.SphereGeometry(1, 32, 20);

    this.skyMaterial = new THREE.ShaderMaterial({
      side: THREE.BackSide,
      depthWrite: false,
      fog: false,
      uniforms: {
        uTopColor: { value: this.skyColor.clone() },
        uHorizonColor: { value: this.horizonColor.clone() },
        uSunDir: { value: this.sunDirection.clone() },
        uSunColor: { value: this.sunColor.clone() },
      },
      vertexShader: /* glsl */ `
        varying vec3 vDir;
        void main() {
          vDir = normalize(position);
          // Sky is drawn at the far plane and follows the camera, so only the
          // rotation of the view matrix matters.
          vec4 pos = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
          gl_Position = pos.xyww; // force depth to 1.0
        }
      `,
      fragmentShader: /* glsl */ `
        uniform vec3 uTopColor;
        uniform vec3 uHorizonColor;
        uniform vec3 uSunDir;
        uniform vec3 uSunColor;
        varying vec3 vDir;

        void main() {
          vec3 d = normalize(vDir);
          float h = clamp(d.y, 0.0, 1.0);

          // Non-linear gradient: the horizon band is compressed, which is what
          // it looks like in reality and what makes the dome not read as a ball.
          float t = pow(h, 0.42);
          vec3 color = mix(uHorizonColor, uTopColor, t);

          // Warm haze near the horizon.
          float haze = pow(1.0 - h, 4.0);
          color = mix(color, uHorizonColor * 1.08, haze * 0.5);

          // Sun disc and its surrounding glow.
          float sunDot = max(dot(d, normalize(uSunDir)), 0.0);
          float glow = pow(sunDot, 22.0) * 0.55 + pow(sunDot, 4.0) * 0.18;
          color += uSunColor * glow;

          // Subtle below-horizon darkening so the dome bottom is not flat.
          color *= mix(0.62, 1.0, smoothstep(-0.25, 0.05, d.y));

          gl_FragColor = vec4(color, 1.0);
          #include <tonemapping_fragment>
          #include <colorspace_fragment>
        }
      `,
    });

    this.sky = new THREE.Mesh(geom, this.skyMaterial);
    // Large enough to sit outside any geometry; depth is forced to 1 anyway.
    this.sky.scale.setScalar(4000);
    this.sky.frustumCulled = false;
    this.sky.renderOrder = -1000;
    this.sky.name = 'Sky';
    this.scene.add(this.sky);
  }

  /**
   * Keep the sky centred on the camera and slide the shadow frustum with it.
   *
   * Shadow-map texel snapping: without it, sub-texel movement of the shadow
   * camera makes every shadow edge shimmer as the player walks. Rounding the
   * camera position to whole texels fixes it completely.
   */
  update(cameraPos) {
    this.sky.position.copy(cameraPos);

    if (!this.quality.shadows) return;

    // Project the camera position onto the shadow camera's axes and snap.
    const texel = this.shadowTexelSize;
    const snappedX = Math.round(cameraPos.x / texel) * texel;
    const snappedZ = Math.round(cameraPos.z / texel) * texel;

    this.sunTarget.position.set(snappedX, cameraPos.y, snappedZ);
    this.sunTarget.updateMatrixWorld();

    this._tmp.copy(this.sunDirection).multiplyScalar(150);
    this.sun.position.set(
      snappedX + this._tmp.x,
      cameraPos.y + this._tmp.y,
      snappedZ + this._tmp.z
    );
    this.sun.updateMatrixWorld();
    this.sun.shadow.camera.updateProjectionMatrix();
  }

  /** Adjust for quality changes at runtime. */
  applyQuality(quality) {
    this.quality = quality;
    this.sun.castShadow = quality.shadows;
    if (quality.shadows) {
      const s = quality.shadowMapSize;
      if (this.sun.shadow.mapSize.x !== s) {
        this.sun.shadow.mapSize.set(s, s);
        // Force the shadow map to be reallocated at the new size.
        if (this.sun.shadow.map) {
          this.sun.shadow.map.dispose();
          this.sun.shadow.map = null;
        }
        this.shadowTexelSize = (this.shadowExtent * 2) / s;
      }
    }
  }

  dispose() {
    this.sky.geometry.dispose();
    this.skyMaterial.dispose();
    this.scene.remove(this.sky, this.sun, this.hemi, this.ambient, this.sunTarget);
  }
}
