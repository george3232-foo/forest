import * as THREE from 'three';
import { groundTextures, rockTextures, mossTexture } from '../assets/ProceduralTextures.js';

/**
 * Terrain material.
 *
 * Blends three surfaces — dirt, rock and moss — by slope and world height,
 * with triplanar projection on the rock layer. Triplanar matters here: on a
 * near-vertical cliff a UV-mapped texture smears into vertical streaks, and
 * that smear is one of the loudest "this is a hobby demo" signals there is.
 *
 * Built on MeshStandardMaterial via onBeforeCompile so shadows, fog and tone
 * mapping keep working without reimplementing them.
 */
export function createTerrainMaterial() {
  const ground = groundTextures(512);
  const rock = rockTextures(512);
  const moss = mossTexture(256);

  ground.map.repeat.set(1, 1);
  rock.map.repeat.set(1, 1);

  const material = new THREE.MeshStandardMaterial({
    map: ground.map,
    normalMap: ground.normalMap,
    roughnessMap: ground.roughnessMap,
    roughness: 0.95,
    metalness: 0.0,
    normalScale: new THREE.Vector2(1.1, 1.1),
    // Terrain vertex colours carry a cheap large-scale colour variation baked
    // at build time; multiplying them in avoids another texture fetch.
    vertexColors: true,
  });

  material.userData.uniforms = {
    uRockMap: { value: rock.map },
    uRockNormal: { value: rock.normalMap },
    uMossMap: { value: moss },
    uGroundScale: { value: 0.09 },
    uRockScale: { value: 0.055 },
    uMossScale: { value: 0.13 },
    // Slope thresholds (as 1 - normal.y) for the dirt→rock transition.
    uRockStart: { value: 0.34 },
    uRockEnd: { value: 0.62 },
  };

  material.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, material.userData.uniforms);

    shader.vertexShader = shader.vertexShader
      .replace(
        '#include <common>',
        /* glsl */ `
        #include <common>
        varying vec3 vWorldPos;
        varying vec3 vWorldNormal;
        `
      )
      .replace(
        '#include <worldpos_vertex>',
        /* glsl */ `
        #include <worldpos_vertex>
        vWorldPos = (modelMatrix * vec4(transformed, 1.0)).xyz;
        vWorldNormal = normalize(mat3(modelMatrix) * objectNormal);
        `
      );

    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        /* glsl */ `
        #include <common>
        varying vec3 vWorldPos;
        varying vec3 vWorldNormal;
        uniform sampler2D uRockMap;
        uniform sampler2D uRockNormal;
        uniform sampler2D uMossMap;
        uniform float uGroundScale;
        uniform float uRockScale;
        uniform float uMossScale;
        uniform float uRockStart;
        uniform float uRockEnd;

        /**
         * Triplanar sample: project the texture along all three world axes and
         * blend by the squared normal. Cost is 3 fetches instead of 1, spent
         * only on the rock layer where the payoff is visible.
         */
        vec3 triplanar(sampler2D tex, vec3 pos, vec3 nrm, float scale) {
          vec3 blend = abs(nrm);
          blend = pow(blend, vec3(4.0));          // sharpen so seams are narrow
          blend /= max(blend.x + blend.y + blend.z, 0.0001);
          vec3 xz = texture2D(tex, pos.xz * scale).rgb;
          vec3 xy = texture2D(tex, pos.xy * scale).rgb;
          vec3 zy = texture2D(tex, pos.zy * scale).rgb;
          return xz * blend.y + xy * blend.z + zy * blend.x;
        }

        /**
         * Two samples of the same texture at different scales, blended by a
         * low-frequency mask. Breaks the visible tiling grid that single-scale
         * sampling produces across large terrain.
         */
        vec3 detile(sampler2D tex, vec2 uv, float scale) {
          vec3 a = texture2D(tex, uv * scale).rgb;
          vec3 b = texture2D(tex, uv * scale * 0.37 + vec2(0.37, 0.61)).rgb;
          float m = texture2D(tex, uv * scale * 0.021).r;
          return mix(a, b, smoothstep(0.35, 0.65, m));
        }

        /**
         * Ground surface with a close-range detail octave.
         *
         * The base scale has to stay low or the macro tiling pattern becomes
         * obvious across open terrain — but a 512px texture stretched over 11m
         * is only ~4.6cm per pixel, so up close the ground smears into blurry
         * blobs with no readable grain.
         *
         * Adding a second, much higher-frequency sample fixes that: it carries
         * the fine grit and litter detail the eye expects within a couple of
         * metres, and it is faded out with distance so it never contributes
         * aliasing noise on far chunks where it would be sub-pixel anyway.
         *
         * Applied as an overlay around unit brightness rather than a plain mix,
         * so it modulates the base colour instead of washing it toward grey.
         */
        vec3 groundSurface(sampler2D tex, vec2 uv, float scale, float viewDist) {
          vec3 base = detile(tex, uv, scale);

          float detailFade = 1.0 - smoothstep(9.0, 34.0, viewDist);
          if (detailFade < 0.004) return base;

          vec3 fine = texture2D(tex, uv * scale * 7.3 + vec2(0.19, 0.71)).rgb;
          // Luminance of the fine sample, centred on its own mean so the overlay
          // is brightness-neutral overall.
          float fl = dot(fine, vec3(0.2126, 0.7152, 0.0722));
          float overlay = (fl - 0.42) * 0.85;
          return base * (1.0 + overlay * detailFade);
        }
        `
      )
      .replace(
        '#include <map_fragment>',
        /* glsl */ `
        // --- layered terrain surface -------------------------------------
        vec3 wn = normalize(vWorldNormal);
        float slope = 1.0 - wn.y;

        float terrainViewDist = length(vWorldPos - cameraPosition);
        vec3 dirtCol = groundSurface(map, vWorldPos.xz, uGroundScale, terrainViewDist);
        vec3 rockCol = triplanar(uRockMap, vWorldPos, wn, uRockScale);

        float rockMix = smoothstep(uRockStart, uRockEnd, slope);
        vec3 surface = mix(dirtCol, rockCol, rockMix);

        // Moss favours flat, sheltered, damp ground. vColor.g carries the baked
        // moisture term from the chunk builder.
        //
        // The patchiness mask is driven by a dedicated low-frequency sample and
        // remapped with a wide, low window. uMossMap is an sRGB texture, so the
        // shader receives it gamma-decoded — its green channel lands around
        // 0.05..0.30, not the 0.26..0.56 the canvas wrote. Thresholding against
        // the encoded range collapses the mask to zero and the moss silently
        // never appears.
        float mossNoise = texture2D(uMossMap, vWorldPos.xz * 0.014).g;
        float mossPatch = smoothstep(0.04, 0.22, mossNoise);
        float mossMask = (1.0 - smoothstep(0.12, 0.42, slope)) * vColor.g * mossPatch;
        vec3 mossCol = detile(uMossMap, vWorldPos.xz, uMossScale);
        surface = mix(surface, mossCol, clamp(mossMask * 1.25, 0.0, 0.9));

        // vColor.r tints by temperature; vColor.b darkens damp ground.
        surface *= vec3(0.85 + vColor.r * 0.3, 0.9 + vColor.r * 0.15, 0.85 + vColor.r * 0.1);
        surface *= mix(1.0, 0.72, vColor.b);

        diffuseColor.rgb = surface * diffuse;
        `
      )
      .replace(
        '#include <normal_fragment_maps>',
        /* glsl */ `
        #include <normal_fragment_maps>
        // Blend in triplanar rock normals on steep faces.
        {
          float slopeN = 1.0 - normalize(vWorldNormal).y;
          float rm = smoothstep(uRockStart, uRockEnd, slopeN);
          if (rm > 0.01) {
            vec3 rn = triplanar(uRockNormal, vWorldPos, normalize(vWorldNormal), uRockScale);
            rn = rn * 2.0 - 1.0;
            normal = normalize(mix(normal, normalize(normal + rn * 0.8), rm));
          }
        }
        `
      );
  };

  return material;
}
