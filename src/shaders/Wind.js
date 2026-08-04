import * as THREE from 'three';

/**
 * Shared wind system.
 *
 * One global wind state drives trees, grass, ferns and leaf particles. Using a
 * single set of uniforms is what makes the forest feel like one place rather
 * than a collection of independently wobbling props — a gust visibly crosses
 * the whole scene at the same time.
 *
 * The GLSL below is injected into stock MeshStandardMaterial via onBeforeCompile
 * so we keep three.js lighting, shadows and fog for free instead of writing a
 * full custom material.
 */

export const windUniforms = {
  uTime: { value: 0 },
  uWindDir: { value: new THREE.Vector2(0.82, 0.57) },
  uWindStrength: { value: 1.0 },
  // Large-scale gust travelling across the world.
  uGustScale: { value: 0.011 },
  uGustSpeed: { value: 0.42 },
};

/**
 * GLSL helper injected into every wind-affected material.
 *
 * `windOffset` returns a world-space displacement. The `phase` argument
 * de-syncs neighbouring instances, `stiffness` is 0 at the anchored base and 1
 * at the free tip, and the result is scaled by a per-object flexibility.
 */
export const WIND_GLSL = /* glsl */ `
uniform float uTime;
uniform vec2 uWindDir;
uniform float uWindStrength;
uniform float uGustScale;
uniform float uGustSpeed;

// Cheap 2D hash — used for per-instance phase offsets.
float windHash(vec2 p) {
  return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453123);
}

// Smooth value noise for the gust field. Two octaves is plenty; the eye reads
// gust *timing*, not gust detail.
float windNoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  float a = windHash(i);
  float b = windHash(i + vec2(1.0, 0.0));
  float c = windHash(i + vec2(0.0, 1.0));
  float d = windHash(i + vec2(1.0, 1.0));
  return mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
}

/**
 * worldPos  - world-space position of the vertex (for the travelling gust)
 * phase     - per-instance random offset so neighbours do not move in lockstep
 * stiffness - 0 at anchored base, 1 at free tip
 * flex      - overall flexibility multiplier for this object type
 */
vec3 windOffset(vec3 worldPos, float phase, float stiffness, float flex) {
  // Travelling gust front: noise sampled along the wind direction, advected
  // with time, so gusts sweep across the terrain.
  vec2 gustCoord = worldPos.xz * uGustScale - uWindDir * uTime * uGustSpeed;
  float gust = windNoise(gustCoord);
  gust = gust * gust;                       // bias toward calm with occasional swells
  float strength = uWindStrength * (0.35 + gust * 1.5);

  // Primary sway: slow, large amplitude.
  float t = uTime * 1.05 + phase * 6.2831;
  float sway = sin(t) * 0.6 + sin(t * 0.53 + 1.7) * 0.4;

  // Secondary flutter: fast, small amplitude. Without this, foliage reads as
  // rubbery; with it, leaves feel light.
  float flutter = sin(t * 4.3 + worldPos.x * 0.5) * 0.18
                + sin(t * 6.7 + worldPos.z * 0.5) * 0.12;

  float amp = stiffness * stiffness * flex * strength;
  vec3 offset;
  offset.xz = uWindDir * (sway + flutter) * amp;
  // Slight vertical dip: a bending branch shortens its vertical reach.
  offset.y = -abs(sway) * amp * 0.22;
  return offset;
}
`;

/**
 * Patch a MeshStandardMaterial so its vertices bend in the wind.
 *
 * @param {THREE.Material} material          target material (mutated)
 * @param {object}  opts
 * @param {number}  opts.flex                overall flexibility
 * @param {boolean} opts.instanced           read phase from an instanced attribute
 * @param {string}  opts.stiffnessExpr       GLSL expression yielding 0..1 stiffness
 * @param {string}  opts.phaseExpr           GLSL expression yielding a phase value
 * @param {boolean} opts.applyToShadow       also displace in the shadow (depth) pass
 */
export function applyWind(material, opts = {}) {
  const {
    flex = 1.0,
    stiffnessExpr = 'clamp(position.y / 6.0, 0.0, 1.0)',
    phaseExpr = 'windHash(vec2(instanceMatrix[3][0], instanceMatrix[3][2]))',
    applyToShadow = true,
  } = opts;

  material.onBeforeCompile = (shader) => {
    shader.uniforms.uTime = windUniforms.uTime;
    shader.uniforms.uWindDir = windUniforms.uWindDir;
    shader.uniforms.uWindStrength = windUniforms.uWindStrength;
    shader.uniforms.uGustScale = windUniforms.uGustScale;
    shader.uniforms.uGustSpeed = windUniforms.uGustSpeed;
    shader.uniforms.uFlex = { value: flex };

    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', `#include <common>\nuniform float uFlex;\n${WIND_GLSL}`)
      .replace(
        '#include <begin_vertex>',
        /* glsl */ `
        #include <begin_vertex>
        {
          // Reconstruct world position for the gust lookup. instanceMatrix is
          // only defined on instanced meshes, hence the branch at patch time.
          vec4 windWorld = modelMatrix * ${
            opts.instanced !== false ? 'instanceMatrix * ' : ''
          }vec4(transformed, 1.0);
          float wPhase = ${phaseExpr};
          float wStiff = ${stiffnessExpr};
          vec3 wOff = windOffset(windWorld.xyz, wPhase, wStiff, uFlex);
          // Offset is world-space; rotate it back into object space so it
          // survives the model matrix that follows.
          transformed += (inverse(mat3(modelMatrix)) * wOff);
        }
        `
      );

    material.userData.shader = shader;
  };

  // Shadows are rendered with a separate depth material. Without the same
  // displacement there, foliage shadows stay rigid while the foliage moves —
  // an immediately obvious artefact in low sun.
  if (applyToShadow) {
    material.customProgramCacheKey = () => `wind_${flex}_${stiffnessExpr}`;
  }

  return material;
}

/**
 * Build a depth material that matches a wind-patched material, so shadows bend
 * in step with the geometry casting them.
 */
export function makeWindDepthMaterial(opts = {}) {
  const {
    flex = 1.0,
    stiffnessExpr = 'clamp(position.y / 6.0, 0.0, 1.0)',
    phaseExpr = 'windHash(vec2(instanceMatrix[3][0], instanceMatrix[3][2]))',
    alphaMap = null,
    alphaTest = 0.4,
    // Extra attribute declarations the stiffness/phase expressions rely on.
    // The depth pass compiles its own program, so any custom attribute used by
    // the main material must be declared here too or the shader fails to link.
    attributes = 'attribute float aStiffness;',
  } = opts;

  const mat = new THREE.MeshDepthMaterial({
    depthPacking: THREE.RGBADepthPacking,
    alphaMap,
    alphaTest: alphaMap ? alphaTest : 0,
  });

  mat.onBeforeCompile = (shader) => {
    shader.uniforms.uTime = windUniforms.uTime;
    shader.uniforms.uWindDir = windUniforms.uWindDir;
    shader.uniforms.uWindStrength = windUniforms.uWindStrength;
    shader.uniforms.uGustScale = windUniforms.uGustScale;
    shader.uniforms.uGustSpeed = windUniforms.uGustSpeed;
    shader.uniforms.uFlex = { value: flex };

    shader.vertexShader = shader.vertexShader
      .replace(
        '#include <common>',
        `#include <common>\n${attributes}\nuniform float uFlex;\n${WIND_GLSL}`
      )
      .replace(
        '#include <begin_vertex>',
        /* glsl */ `
        #include <begin_vertex>
        {
          vec4 windWorld = modelMatrix * ${
            opts.instanced !== false ? 'instanceMatrix * ' : ''
          }vec4(transformed, 1.0);
          float wPhase = ${phaseExpr};
          float wStiff = ${stiffnessExpr};
          transformed += (inverse(mat3(modelMatrix)) * windOffset(windWorld.xyz, wPhase, wStiff, uFlex));
        }
        `
      );
  };

  // Distinct cache key per configuration, otherwise three.js reuses one
  // compiled program across materials whose injected GLSL differs.
  mat.customProgramCacheKey = () => `winddepth_${flex}_${stiffnessExpr}_${attributes}`;

  return mat;
}

/** Advance wind time and vary gust strength slowly over minutes. */
export function updateWind(elapsed) {
  windUniforms.uTime.value = elapsed;
  // Slow breathing between calm and breezy keeps long sessions from feeling
  // like a looping animation.
  const breath = Math.sin(elapsed * 0.037) * 0.5 + Math.sin(elapsed * 0.011) * 0.5;
  windUniforms.uWindStrength.value = 0.75 + breath * 0.45;
}
