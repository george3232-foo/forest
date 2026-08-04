import * as THREE from 'three';
import { makeRNG } from '../core/Noise.js';
import { softSprite, foamTexture, rockTextures } from '../assets/ProceduralTextures.js';
import { buildBoulder } from '../vegetation/PropFactory.js';

/**
 * Waterfall: the scene's focal point.
 *
 * Composed of five layers, each cheap on its own, convincing together:
 *
 *  1. A curved falling sheet with vertically scrolling distortion.
 *  2. A wet rock face behind it, so the fall reads as attached to the cliff.
 *  3. Spray particles at the impact point, thrown upward and outward.
 *  4. A slow-rising mist column that catches the sun.
 *  5. A churning foam disc on the water at the base.
 *
 * The site is chosen by WorldSampler.findWaterfallSite() — steep ground near
 * the river — and the surrounding terrain is not modified. Instead the fall is
 * fitted to whatever ledge the terrain provides, which keeps generation and
 * rendering decoupled.
 */

export class Waterfall {
  constructor(scene, sampler, quality) {
    this.scene = scene;
    this.sampler = sampler;
    this.quality = quality;

    this.group = new THREE.Group();
    this.group.name = 'Waterfall';
    scene.add(this.group);

    const site = sampler.findWaterfallSite();
    this.site = site;

    // Measure the ledge: walk downhill from the site to find the drop and the
    // direction the water should fall.
    const probe = this.measureLedge(site.x, site.z);
    this.top = probe.top;
    this.bottom = probe.bottom;
    this.dir = probe.dir;
    this.height = Math.max(6, probe.top.y - probe.bottom.y);
    this.width = 5.5 + Math.min(4, this.height * 0.22);

    this.buildRockFace();
    this.buildSheet();
    this.buildSpray();
    this.buildMist();
    this.buildBaseFoam();
  }

  /**
   * Find the fall line: sample the terrain in a ring, pick the steepest descent,
   * then follow it until the slope flattens out.
   */
  measureLedge(x, z) {
    let bestDir = new THREE.Vector2(1, 0);
    let bestDrop = -Infinity;
    const h0 = this.sampler.height(x, z);

    for (let i = 0; i < 16; i++) {
      const a = (i / 16) * Math.PI * 2;
      const dx = Math.cos(a);
      const dz = Math.sin(a);
      const drop = h0 - this.sampler.height(x + dx * 9, z + dz * 9);
      if (drop > bestDrop) {
        bestDrop = drop;
        bestDir.set(dx, dz);
      }
    }

    // Walk downhill along the fall line until it levels off, so the base sits
    // on real ground rather than floating or buried.
    let px = x;
    let pz = z;
    let py = h0;
    const stepLen = 2.0;
    for (let i = 0; i < 24; i++) {
      const nx = px + bestDir.x * stepLen;
      const nz = pz + bestDir.y * stepLen;
      const nh = this.sampler.height(nx, nz);
      // Stop once the descent per step becomes gentle.
      if (py - nh < 0.35 && i > 3) break;
      px = nx;
      pz = nz;
      py = nh;
    }

    return {
      top: new THREE.Vector3(x, h0, z),
      bottom: new THREE.Vector3(px, Math.max(py, this.sampler.waterLevel - 0.4), pz),
      dir: bestDir,
    };
  }

  /**
   * Wet rock around the fall.
   *
   * Two distinct roles, and conflating them was the original bug: rocks were
   * distributed evenly *along* the fall line, which put them hanging in mid-air
   * directly in front of the falling water and completely buried the sheet.
   *
   *  - A shoulder course flanking the lip, offset sideways beyond the sheet's
   *    half-width so it frames the fall instead of covering it. These hide the
   *    seam where the sheet meets the terrain.
   *  - A debris apron at the base, spread on the ground where fallen rock
   *    actually accumulates.
   *
   * Nothing is placed in the open span between lip and pool, because in a real
   * fall that volume is water and air.
   */
  buildRockFace() {
    const tex = rockTextures(512);
    const mat = new THREE.MeshStandardMaterial({
      map: tex.map,
      normalMap: tex.normalMap,
      roughnessMap: tex.roughnessMap,
      color: 0x6a6f6a,
      // Wet rock is smooth and slightly reflective — this is the main cue that
      // the rock is soaked rather than just grey.
      roughness: 0.32,
      metalness: 0.06,
    });
    this.rockMat = mat;

    const rng = makeRNG(4242);
    // Base size 1.0: buildBoulder's scale argument and the per-instance scale
    // below both multiply, so baking a large size in here compounds into
    // boulders several times the intended size.
    const geoms = [0, 1, 2, 3].map((i) => buildBoulder(4300 + i * 61, 1.0));
    this.rockGeoms = geoms;

    const shoulderCount = 10;
    const apronCount = 8;
    const total = shoulderCount + apronCount;
    const perGeom = Math.ceil(total / geoms.length) + 1;
    const meshes = geoms.map((g) => new THREE.InstancedMesh(g, mat, perGeom));
    const counts = new Array(geoms.length).fill(0);

    const m4 = new THREE.Matrix4();
    const q = new THREE.Quaternion();
    const pos = new THREE.Vector3();
    const scl = new THREE.Vector3();
    // Unit vectors: `dir` points downstream, `perp` across the channel.
    const perp = new THREE.Vector3(-this.dir.y, 0, this.dir.x).normalize();
    const halfW = this.width * 0.5;

    const place = (i) => {
      const gi = i % geoms.length;
      m4.compose(pos, q, scl);
      meshes[gi].setMatrixAt(counts[gi]++, m4);
    };

    // --- shoulders: flank the fall, never cross it ------------------------
    for (let i = 0; i < shoulderCount; i++) {
      const side = i % 2 === 0 ? 1 : -1;
      // Fraction of the way down the fall, biased toward the top where the
      // cliff face is what the eye reads.
      const t = (Math.floor(i / 2) / Math.max(1, shoulderCount / 2 - 1)) * 0.62;

      pos.lerpVectors(this.top, this.bottom, t);
      // Push clear of the sheet's edge so the water stays visible.
      pos.addScaledVector(perp, side * (halfW + 0.9 + rng() * 1.6));
      // Recess slightly upstream so shoulders sit against the rock, not in front.
      pos.addScaledVector(new THREE.Vector3(this.dir.x, 0, this.dir.y), -0.8 - rng() * 0.8);
      // Sink into the slope rather than resting on it.
      pos.y -= 0.5 + rng() * 0.9;

      const s = 0.9 + rng() * 1.1;
      scl.set(s, s * (0.7 + rng() * 0.5), s);
      q.setFromEuler(new THREE.Euler(rng() * 0.5, rng() * Math.PI * 2, rng() * 0.5));
      place(i);
    }

    // --- apron: debris on the ground at the plunge pool -------------------
    for (let i = 0; i < apronCount; i++) {
      const ang = rng() * Math.PI * 2;
      // Ring around the impact point, kept outside the foam disc's centre.
      const r = halfW * (0.7 + rng() * 1.5);
      pos.set(
        this.bottom.x + Math.cos(ang) * r,
        this.sampler.height(this.bottom.x + Math.cos(ang) * r, this.bottom.z + Math.sin(ang) * r),
        this.bottom.z + Math.sin(ang) * r
      );
      pos.y -= 0.35 + rng() * 0.5;

      const s = 0.55 + rng() * 1.0;
      scl.set(s, s * (0.55 + rng() * 0.45), s);
      q.setFromEuler(new THREE.Euler(rng() * 0.7, rng() * Math.PI * 2, rng() * 0.7));
      place(shoulderCount + i);
    }

    for (let gi = 0; gi < meshes.length; gi++) {
      meshes[gi].count = counts[gi];
      meshes[gi].instanceMatrix.needsUpdate = true;
      meshes[gi].castShadow = this.quality.shadows;
      meshes[gi].receiveShadow = this.quality.shadows;
      // Instance matrices place these far from the geometry origin, so the
      // per-geometry bounding sphere would cull them at the wrong position.
      meshes[gi].frustumCulled = false;
      this.group.add(meshes[gi]);
    }
    this.rockMeshes = meshes;
  }

  /**
   * The falling sheet.
   *
   * A curved ribbon rather than a flat plane: real falls bow outward as water
   * leaves the lip and accelerates. The shader scrolls two noise layers
   * downward at different rates to sell acceleration, and stretches the
   * streaks vertically toward the base.
   */
  buildSheet() {
    const segments = 18;
    const positions = [];
    const uvs = [];
    const indices = [];

    const perp = new THREE.Vector3(-this.dir.y, 0, this.dir.x).normalize();
    const fall = new THREE.Vector3().subVectors(this.bottom, this.top);

    for (let i = 0; i <= segments; i++) {
      const t = i / segments;
      // Parabolic outward bow: water leaves the lip horizontally and falls.
      const bowOut = Math.sin(t * Math.PI * 0.55) * 1.6;
      const y = this.top.y + fall.y * t;
      const cx = this.top.x + fall.x * t + this.dir.x * bowOut;
      const cz = this.top.z + fall.z * t + this.dir.y * bowOut;

      // The sheet widens as it falls and spreads.
      const halfW = this.width * 0.5 * (0.75 + t * 0.55);

      for (let side = 0; side < 2; side++) {
        const s = side === 0 ? -1 : 1;
        positions.push(cx + perp.x * halfW * s, y, cz + perp.z * halfW * s);
        uvs.push(side, t);
      }
    }

    for (let i = 0; i < segments; i++) {
      const a = i * 2;
      indices.push(a, a + 2, a + 1, a + 1, a + 2, a + 3);
    }

    const geom = new THREE.BufferGeometry();
    geom.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
    geom.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
    geom.setIndex(indices);
    geom.computeVertexNormals();

    const foam = foamTexture(256);
    foam.wrapS = foam.wrapT = THREE.RepeatWrapping;

    this.sheetMaterial = new THREE.ShaderMaterial({
      transparent: true,
      depthWrite: false,
      side: THREE.DoubleSide,
      uniforms: {
        uTime: { value: 0 },
        uFoamMap: { value: foam },
        uSunColor: { value: new THREE.Color(0xffd6a0) },
        uSkyColor: { value: new THREE.Color(0x8fb0d8) },
        uFogColor: { value: new THREE.Color(0x9fb3a8) },
        uFogNear: { value: 30 },
        uFogFar: { value: 260 },
        uHeight: { value: this.height },
      },
      vertexShader: /* glsl */ `
        varying vec2 vUv;
        varying float vFogDepth;
        varying vec3 vWorldPos;
        void main() {
          vUv = uv;
          vec4 world = modelMatrix * vec4(position, 1.0);
          vWorldPos = world.xyz;
          vec4 mv = viewMatrix * world;
          vFogDepth = -mv.z;
          gl_Position = projectionMatrix * mv;
        }
      `,
      fragmentShader: /* glsl */ `
        uniform float uTime;
        uniform sampler2D uFoamMap;
        uniform vec3 uSunColor;
        uniform vec3 uSkyColor;
        uniform vec3 uFogColor;
        uniform float uFogNear;
        uniform float uFogFar;
        uniform float uHeight;

        varying vec2 vUv;
        varying float vFogDepth;
        varying vec3 vWorldPos;

        void main() {
          float t = uTime;

          /**
           * Free-fall kinematics.
           *
           * Water leaving the lip accelerates under gravity, so its speed at a
           * fraction y down a fall of height H is v = sqrt(2*g*H*y). Everything
           * below derives from that single quantity, which is what makes the
           * fall read as water under gravity rather than a scrolling texture:
           *
           *  - texture scroll rate follows v, so the water visibly speeds up
           *  - vertical streaks stretch in proportion to v
           *  - the sheet thins as it accelerates, by continuity (A*v = const)
           *  - break-up into droplets grows with v
           */
          float fallDist = max(vUv.y * uHeight, 0.001);
          float speed = sqrt(2.0 * 9.81 * fallDist);          // m/s
          // Normalised against terminal-ish speed at the base for shaping terms.
          float speedNorm = speed / sqrt(2.0 * 9.81 * max(uHeight, 1.0));

          // Continuity: the sheet must thin as it speeds up. Clamped so the
          // base does not vanish entirely once aerated.
          float lipSpeed = sqrt(2.0 * 9.81 * 0.35);
          float thinning = clamp(lipSpeed / speed, 0.25, 1.0);

          // Scroll the detail layers at the physical fall speed, converted from
          // metres to UV units. Two rates so the sheet has internal structure.
          float uvPerMetre = 1.0 / max(uHeight, 1.0);
          float scrollA = t * speed * uvPerMetre * 1.6;
          float scrollB = t * speed * uvPerMetre * 2.7;

          // Vertical stretch grows with speed: fast water smears into threads.
          float stretchA = mix(1.6, 0.55, speedNorm);
          float stretchB = mix(0.9, 0.3, speedNorm);

          vec2 uvA = vec2(vUv.x * 2.2, vUv.y * stretchA - scrollA);
          vec2 uvB = vec2(vUv.x * 3.7 + 0.31, vUv.y * stretchB - scrollB);

          float a = texture2D(uFoamMap, uvA).a;
          float b = texture2D(uFoamMap, uvB).a;
          float streak = a * 0.6 + b * 0.7;

          // Vertical structure: coherent sheet at the lip, breaking into
          // droplets lower down as the jet becomes unstable.
          float lip = 1.0 - smoothstep(0.0, 0.15, vUv.y);
          float breakup = smoothstep(0.3, 1.0, vUv.y) * (0.4 + speedNorm * 0.6);
          streak = mix(streak, streak * (0.5 + b * 1.4), breakup);

          // Edges are thinner than the middle, and thin further as the sheet
          // spreads and accelerates.
          float edge = 1.0 - pow(abs(vUv.x * 2.0 - 1.0), 2.6);

          float density = clamp((0.3 + streak * 0.9) * edge * thinning, 0.0, 1.0);
          density = mix(density, min(1.0, density + 0.55), lip);

          /**
           * Colour from air entrainment.
           *
           * Aerated water is white because entrained bubbles scatter light
           * diffusely; solid water stays blue-green because it still absorbs
           * red. Aeration rises with fall speed and break-up, so the fall
           * naturally goes from glassy at the lip to white at the base.
           */
          float aeration = clamp(streak * 0.55 + breakup * 0.55 + speedNorm * 0.3, 0.0, 1.0);
          vec3 solid = vec3(0.30, 0.46, 0.44);
          vec3 aerated = vec3(0.95, 0.98, 0.97);
          vec3 color = mix(solid, aerated, aeration);

          // Lit by sky plus sun; aerated water scatters far more of it.
          vec3 light = uSkyColor * 0.45 + uSunColor * 0.8;
          color *= light * (0.55 + aeration * 0.6);

          // Opacity tracks aeration and thickness: the glassy lip is see-through,
          // the churning base is opaque.
          float alpha = clamp(density * (0.55 + aeration * 0.5), 0.0, 1.0);

          float fog = smoothstep(uFogNear, uFogFar, vFogDepth);
          color = mix(color, uFogColor, fog);

          gl_FragColor = vec4(color, alpha);
          #include <tonemapping_fragment>
          #include <colorspace_fragment>
        }
      `,
    });

    this.sheet = new THREE.Mesh(geom, this.sheetMaterial);
    this.sheet.renderOrder = 3;
    this.group.add(this.sheet);
  }

  /**
   * Impact spray: particles launched up and outward from the base, with gravity.
   *
   * Simulated entirely in the vertex shader from a per-particle seed and a
   * looping time value. No CPU per-particle work, no buffer uploads per frame.
   */
  buildSpray() {
    const count = Math.floor(700 * this.quality.particleDensity);
    if (count < 20) {
      this.spray = null;
      return;
    }

    const geom = new THREE.BufferGeometry();
    const seeds = new Float32Array(count * 4);
    const positions = new Float32Array(count * 3); // required attribute, unused
    const rng = makeRNG(5150);

    for (let i = 0; i < count; i++) {
      seeds[i * 4] = rng(); // launch angle
      seeds[i * 4 + 1] = 0.55 + rng() * 0.9; // launch speed
      seeds[i * 4 + 2] = rng(); // lifetime phase offset
      seeds[i * 4 + 3] = 0.4 + rng() * 1.4; // size
    }
    geom.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    geom.setAttribute('aSeed', new THREE.BufferAttribute(seeds, 4));
    geom.boundingSphere = new THREE.Sphere(this.bottom.clone(), 18);

    this.sprayMaterial = new THREE.ShaderMaterial({
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      uniforms: {
        uTime: { value: 0 },
        uOrigin: { value: this.bottom.clone() },
        uSprite: { value: softSprite(64) },
        uSunColor: { value: new THREE.Color(0xffd6a0) },
        uPixelRatio: { value: 1 },
        /**
         * Impact speed of the falling water, sqrt(2*g*h), in m/s.
         *
         * Spray is water rebounding off the pool, so its launch speed is a
         * fraction of the speed the sheet arrives with. Deriving it from the
         * fall's actual height means a tall fall throws spray correspondingly
         * further, instead of every fall producing an identical fountain.
         */
        uImpactSpeed: { value: Math.sqrt(2 * 9.81 * Math.max(this.height, 1)) },
        /**
         * Nominal droplet cluster diameter in metres. Individual spray droplets
         * are millimetric, but a rendered sprite stands in for a small cluster
         * of them, so a few centimetres is the honest scale.
         */
        uDropletSize: { value: 0.07 },
        /** Viewport height in px, needed to convert projected size to pixels. */
        uViewportHeight: { value: 1080 },
        uFogColor: { value: new THREE.Color(0x9fb3a8) },
        uFogFar: { value: 260 },
      },
      vertexShader: /* glsl */ `
        attribute vec4 aSeed;
        uniform float uTime;
        uniform vec3 uOrigin;
        uniform float uPixelRatio;
        uniform float uImpactSpeed;
        uniform float uDropletSize;
        uniform float uViewportHeight;
        varying float vAlpha;
        varying float vFogDepth;

        void main() {
          float angle = aSeed.x * 6.2831;
          float speedVar = aSeed.y;
          float phase = aSeed.z;
          float size = aSeed.w;

          /**
           * Ballistic spray with real projectile motion.
           *
           * Launch speed is a restitution fraction of the sheet's impact speed
           * (sqrt(2*g*h)), so the spray scales with the fall rather than using
           * hand-tuned constants. Lifetime is then derived from that launch
           * speed too: a droplet thrown up at v_y returns after 2*v_y/g, so
           * particles live exactly as long as their arc lasts instead of being
           * cut off or lingering after landing.
           */
          float launch = uImpactSpeed * 0.28 * speedVar;
          // Splash cone: mostly upward, spreading outward.
          float upFrac = 0.72;
          float outFrac = 0.55;
          vec3 vel = vec3(cos(angle) * launch * outFrac,
                          launch * upFrac,
                          sin(angle) * launch * outFrac);

          // Time of flight for the vertical component under gravity.
          float life = max(2.0 * vel.y / 9.81, 0.25);
          float t = fract(uTime / life + phase) * life;

          // Exact projectile path: p = p0 + v*t + 0.5*g*t^2.
          vec3 pos = uOrigin + vel * t + vec3(0.0, -0.5 * 9.81 * t * t, 0.0);

          // Fade in fast, out slow — reads as droplets dispersing and evaporating.
          float tn = t / life;
          vAlpha = smoothstep(0.0, 0.08, tn) * (1.0 - smoothstep(0.5, 1.0, tn));

          vec4 mv = viewMatrix * vec4(pos, 1.0);
          vFogDepth = -mv.z;
          gl_Position = projectionMatrix * mv;

          /**
           * Point size from a real world-space diameter.
           *
           * projectionMatrix[1][1] is cot(fov/2), so multiplying a world size by
           * it and dividing by view depth gives the exact fraction of the
           * viewport the object subtends; scaling by viewport height converts
           * that to pixels. This is the same projection the rest of the scene
           * uses, so droplets stay consistent with the geometry around them at
           * any distance or field of view.
           *
           * The previous form used an arbitrary 42.0 constant, which made each
           * droplet roughly a metre across — they read as smudges on the lens
           * rather than as water.
           */
          float worldDiameter = uDropletSize * size;
          gl_PointSize = worldDiameter * projectionMatrix[1][1] / max(-mv.z, 0.1)
                       * uViewportHeight * 0.5;
          // Never smaller than a pixel, never so large it becomes a screen blob.
          gl_PointSize = clamp(gl_PointSize, 1.0, 26.0 * uPixelRatio);
        }
      `,
      fragmentShader: /* glsl */ `
        uniform sampler2D uSprite;
        uniform vec3 uSunColor;
        uniform vec3 uFogColor;
        uniform float uFogFar;
        varying float vAlpha;
        varying float vFogDepth;
        void main() {
          vec4 s = texture2D(uSprite, gl_PointCoord);
          float a = s.a * vAlpha * 0.55;
          if (a < 0.01) discard;
          vec3 color = mix(vec3(0.9, 0.95, 0.98), uSunColor, 0.35);
          float fog = smoothstep(0.0, uFogFar, vFogDepth);
          color = mix(color, uFogColor, fog * 0.6);
          gl_FragColor = vec4(color, a);
        }
      `,
    });

    this.spray = new THREE.Points(geom, this.sprayMaterial);
    this.spray.frustumCulled = true;
    this.spray.renderOrder = 4;
    this.group.add(this.spray);
  }

  /**
   * Mist column: large, slow, low-opacity sprites rising from the base.
   * This is what makes god rays visible near the fall.
   */
  buildMist() {
    const count = Math.floor(90 * this.quality.particleDensity);
    if (count < 8) {
      this.mist = null;
      return;
    }

    const geom = new THREE.BufferGeometry();
    const seeds = new Float32Array(count * 4);
    const positions = new Float32Array(count * 3);
    const rng = makeRNG(6161);
    for (let i = 0; i < count; i++) {
      seeds[i * 4] = rng();
      seeds[i * 4 + 1] = rng();
      seeds[i * 4 + 2] = rng();
      seeds[i * 4 + 3] = 6 + rng() * 12;
    }
    geom.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    geom.setAttribute('aSeed', new THREE.BufferAttribute(seeds, 4));
    geom.boundingSphere = new THREE.Sphere(this.bottom.clone(), 30);

    this.mistMaterial = new THREE.ShaderMaterial({
      transparent: true,
      depthWrite: false,
      uniforms: {
        uTime: { value: 0 },
        uOrigin: { value: this.bottom.clone() },
        uSprite: { value: softSprite(64) },
        uColor: { value: new THREE.Color(0xd8e4e0) },
        uPixelRatio: { value: 1 },
        uViewportHeight: { value: 1080 },
      },
      vertexShader: /* glsl */ `
        attribute vec4 aSeed;
        uniform float uTime;
        uniform vec3 uOrigin;
        uniform float uPixelRatio;
        uniform float uViewportHeight;
        varying float vAlpha;

        void main() {
          float life = 9.0;
          float t = fract(uTime / life + aSeed.z) * life;
          float tn = t / life;

          float angle = aSeed.x * 6.2831;
          float radius = 1.5 + aSeed.y * 5.0 + tn * 6.0;

          vec3 pos = uOrigin;
          pos.x += cos(angle) * radius;
          pos.z += sin(angle) * radius;
          // Slow rise with a gentle drift so the column curls.
          pos.y += tn * 9.0 + sin(uTime * 0.3 + angle) * 0.6;

          vAlpha = smoothstep(0.0, 0.2, tn) * (1.0 - smoothstep(0.4, 1.0, tn));

          vec4 mv = viewMatrix * vec4(pos, 1.0);
          gl_Position = projectionMatrix * mv;
          // Same projection-derived sizing as the spray. Mist puffs are metres
          // across rather than centimetres, and aSeed.w already carries a
          // per-particle size in roughly those units.
          float worldDiameter = aSeed.w * 0.32;
          gl_PointSize = worldDiameter * projectionMatrix[1][1] / max(-mv.z, 0.1)
                       * uViewportHeight * 0.5;
          gl_PointSize = clamp(gl_PointSize, 2.0, 190.0 * uPixelRatio);
        }
      `,
      fragmentShader: /* glsl */ `
        uniform sampler2D uSprite;
        uniform vec3 uColor;
        varying float vAlpha;
        void main() {
          float a = texture2D(uSprite, gl_PointCoord).a * vAlpha * 0.16;
          if (a < 0.004) discard;
          gl_FragColor = vec4(uColor, a);
        }
      `,
    });

    this.mist = new THREE.Points(geom, this.mistMaterial);
    this.mist.renderOrder = 5;
    this.group.add(this.mist);
  }

  /** Churning foam disc where the fall hits the pool. */
  buildBaseFoam() {
    const foam = foamTexture(256);
    foam.wrapS = foam.wrapT = THREE.RepeatWrapping;
    const discRadius = this.width * 1.5;
    const geom = new THREE.CircleGeometry(discRadius, 24);
    geom.rotateX(-Math.PI / 2);

    this.baseFoamMaterial = new THREE.ShaderMaterial({
      transparent: true,
      depthWrite: false,
      uniforms: {
        uTime: { value: 0 },
        uFoamMap: { value: foam },
        // Converts the disc's normalised UVs into metres so foam texel density
        // is independent of how large the fall (and so the disc) turned out.
        uDiscRadius: { value: discRadius },
        // Downstream outflow direction, so the foam drifts the way the pool
        // actually drains rather than in an arbitrary screen-space direction.
        uFlow: { value: new THREE.Vector2(this.dir.x, this.dir.y).normalize() },
      },
      vertexShader: /* glsl */ `
        varying vec2 vUv;
        void main() {
          vUv = uv;
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }
      `,
      fragmentShader: /* glsl */ `
        uniform float uTime;
        uniform sampler2D uFoamMap;
        uniform float uDiscRadius;
        uniform vec2 uFlow;
        varying vec2 vUv;
        void main() {
          vec2 c = vUv - 0.5;
          float r = length(c) * 2.0;

          /**
           * Foam texture sampled in a purely Cartesian frame.
           *
           * Nothing in these UVs may depend on the radial *direction*. Polar
           * sampling (atan(y, x) as a UV axis) puts a coordinate singularity at
           * r = 0 and produces a hard starburst; advecting a radial coordinate
           * outward (base - dir * t) is the same mistake wearing a hat, because
           * base is itself radial, so every fragment still samples along a ray
           * through the texture origin and the result is a bullseye of
           * concentric rings. Either way the artefact lands exactly where
           * plunge-pool foam should be densest and most chaotic.
           *
           * So the lookup is plain world-space XZ in metres, drifting along the
           * outflow. Two layers at incommensurate tile sizes, the second also
           * mirrored and rotated, decorrelate the repeat; the outward surge is
           * carried entirely by the masks below, which are functions of r alone
           * and therefore animate without distorting the texture at all.
           */
          vec2 p = c * 2.0 * uDiscRadius;
          // Tile sizes in metres. Foam clumps read as clumps at a few metres
          // across; much below that and the repeat becomes a visible grid.
          vec2 uv1 = (p + uFlow * uTime * 0.55) / 4.7;
          vec2 uv2 = (p * -0.63 + uFlow.yx * uTime * 0.31) / 2.9 + vec2(0.31, 0.17);
          float f = texture2D(uFoamMap, uv1).a * 0.65 + texture2D(uFoamMap, uv2).a * 0.55;

          // Perturb the radius with the foam value so the radial masks below are
          // not perfect circles — free (no extra fetch) and it stops the surge
          // reading as a shooting-range target.
          float rw = clamp(r + (f - 0.6) * 0.16, 0.0, 1.4);

          // Churn: strongest right under the falling water, dissolving outward.
          float churn = 1.0 - smoothstep(0.0, 0.55, rw);
          // Ring of tossed foam a little way out from the impact point.
          float ring = smoothstep(0.1, 0.32, rw) * (1.0 - smoothstep(0.45, 1.0, rw));
          // Surge: broad swells of foam expanding away from the impact. Low
          // frequency, or it reads as target rings rather than moving water.
          float surge = 0.72 + 0.28 * sin(rw * 5.5 - uTime * 3.0);

          float mask = clamp(churn * 1.15 + ring * 0.75, 0.0, 1.4) * surge;
          float alpha = clamp(f * mask * 1.35, 0.0, 1.0) * 0.8;
          if (alpha < 0.01) discard;
          gl_FragColor = vec4(vec3(0.93, 0.97, 0.95), alpha);
        }
      `,
    });

    this.baseFoam = new THREE.Mesh(geom, this.baseFoamMaterial);
    // Just above the water plane to avoid z-fighting.
    this.baseFoam.position.set(this.bottom.x, this.sampler.waterLevel + 0.06, this.bottom.z);
    this.baseFoam.renderOrder = 3;
    this.group.add(this.baseFoam);
  }

  /**
   * @param {number} elapsed      scene time in seconds
   * @param {number} pixelRatio   renderer pixel ratio
   * @param {number} viewportH    drawing buffer height in px; particle sizes are
   *                              projected into pixels so this must track resize
   */
  update(elapsed, pixelRatio = 1, viewportH = 1080) {
    this.sheetMaterial.uniforms.uTime.value = elapsed;
    this.baseFoamMaterial.uniforms.uTime.value = elapsed;
    if (this.spray) {
      this.sprayMaterial.uniforms.uTime.value = elapsed;
      this.sprayMaterial.uniforms.uPixelRatio.value = pixelRatio;
      this.sprayMaterial.uniforms.uViewportHeight.value = viewportH;
    }
    if (this.mist) {
      this.mistMaterial.uniforms.uTime.value = elapsed;
      this.mistMaterial.uniforms.uPixelRatio.value = pixelRatio;
      this.mistMaterial.uniforms.uViewportHeight.value = viewportH;
    }
  }

  setLighting(sunColor, skyColor, fogColor, fogNear, fogFar) {
    const u = this.sheetMaterial.uniforms;
    u.uSunColor.value.copy(sunColor);
    u.uSkyColor.value.copy(skyColor);
    u.uFogColor.value.copy(fogColor);
    u.uFogNear.value = fogNear;
    u.uFogFar.value = fogFar;
    if (this.spray) {
      this.sprayMaterial.uniforms.uSunColor.value.copy(sunColor);
      this.sprayMaterial.uniforms.uFogColor.value.copy(fogColor);
      this.sprayMaterial.uniforms.uFogFar.value = fogFar;
    }
  }

  /** World position a compass or UI hint can point at. */
  getFocalPoint() {
    return new THREE.Vector3(
      (this.top.x + this.bottom.x) * 0.5,
      (this.top.y + this.bottom.y) * 0.5,
      (this.top.z + this.bottom.z) * 0.5
    );
  }

  dispose() {
    this.sheet.geometry.dispose();
    this.sheetMaterial.dispose();
    this.baseFoam.geometry.dispose();
    this.baseFoamMaterial.dispose();
    if (this.spray) {
      this.spray.geometry.dispose();
      this.sprayMaterial.dispose();
    }
    if (this.mist) {
      this.mist.geometry.dispose();
      this.mistMaterial.dispose();
    }
    for (const m of this.rockMeshes) m.dispose();
    for (const g of this.rockGeoms) g.dispose();
    this.rockMat.dispose();
    this.scene.remove(this.group);
  }
}
