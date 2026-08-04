import * as THREE from 'three';
import { makeRNG } from '../core/Noise.js';
import { barkTextures, leafClusterTexture } from '../assets/ProceduralTextures.js';
import { applyWind, makeWindDepthMaterial } from '../shaders/Wind.js';

/**
 * Procedural tree generation.
 *
 * Trees are built once per (species, variant, LOD) and then drawn with
 * InstancedMesh, so a forest of ten thousand trees costs a handful of draw
 * calls. Each species produces several variants; scatter picks among them so
 * the eye does not lock onto a repeated silhouette.
 *
 * Geometry is built as one merged buffer per tree rather than a hierarchy of
 * meshes. A hierarchy would be easier to write and impossible to instance.
 */

/**
 * Species definitions. These numbers are the whole art direction of the forest,
 * so they are grouped and named rather than scattered through the builder.
 */
export const SPECIES = {
  /** Tall straight conifer — the backbone of the canopy. */
  pine: {
    name: 'pine',
    trunkHeight: [14, 26],
    trunkRadius: [0.32, 0.62],
    taper: 0.16,
    branchLevels: 2,
    branchesPerLevel: [7, 11],
    branchAngle: [1.15, 1.5], // radians from vertical; near-horizontal
    branchLength: [0.28, 0.46], // fraction of trunk height
    branchStartFrac: 0.34,
    leafClusters: [18, 34],
    leafSize: [2.4, 4.2],
    leafHue: 0.34,
    leafFlex: 0.55,
    barkTint: 0x6b5847,
    lean: 0.05,
    canopyShape: 'conic',
  },
  /** Broad deciduous — wide crown, dominant when it appears. */
  oak: {
    name: 'oak',
    trunkHeight: [9, 17],
    trunkRadius: [0.45, 0.95],
    taper: 0.3,
    branchLevels: 3,
    branchesPerLevel: [4, 7],
    branchAngle: [0.55, 1.0],
    branchLength: [0.42, 0.66],
    branchStartFrac: 0.42,
    leafClusters: [26, 46],
    leafSize: [3.4, 6.0],
    leafHue: 0.26,
    leafFlex: 0.9,
    barkTint: 0x5e4a38,
    lean: 0.1,
    canopyShape: 'round',
  },
  /** Slender pale-barked birch — brightness and vertical rhythm. */
  birch: {
    name: 'birch',
    trunkHeight: [11, 19],
    trunkRadius: [0.18, 0.34],
    taper: 0.24,
    branchLevels: 2,
    branchesPerLevel: [4, 7],
    branchAngle: [0.7, 1.15],
    branchLength: [0.3, 0.5],
    branchStartFrac: 0.5,
    leafClusters: [14, 26],
    leafSize: [2.2, 3.6],
    leafHue: 0.22,
    leafFlex: 1.25,
    barkTint: 0xd8d2c4,
    lean: 0.16,
    canopyShape: 'oval',
  },
  /** Ancient giant — rare, huge, the landmark trees. */
  ancient: {
    name: 'ancient',
    trunkHeight: [22, 34],
    trunkRadius: [1.1, 1.9],
    taper: 0.38,
    branchLevels: 3,
    branchesPerLevel: [5, 8],
    branchAngle: [0.75, 1.25],
    branchLength: [0.45, 0.72],
    branchStartFrac: 0.38,
    leafClusters: [40, 68],
    leafSize: [4.5, 8.0],
    leafHue: 0.3,
    leafFlex: 0.7,
    barkTint: 0x4d3f31,
    lean: 0.07,
    canopyShape: 'round',
  },
};

const lerpR = (rng, [a, b]) => a + rng() * (b - a);

/**
 * Append a tapered cylinder (a limb) into the target buffers.
 *
 * Written by hand instead of using CylinderGeometry + merge because we need
 * per-vertex stiffness for the wind shader and a controllable radial count per
 * LOD, and because merging dozens of geometries per tree is measurably slower.
 */
function pushLimb(target, from, to, rFrom, rTo, radial, stiffFrom, stiffTo) {
  const { positions, normals, uvs, stiffness, indices } = target;
  const baseIndex = positions.length / 3;

  const dir = new THREE.Vector3().subVectors(to, from);
  const len = dir.length();
  if (len < 1e-4) return;
  dir.normalize();

  // Any vector not parallel to dir works as a seed for the perpendicular basis.
  const up = Math.abs(dir.y) > 0.95 ? new THREE.Vector3(1, 0, 0) : new THREE.Vector3(0, 1, 0);
  const tangent = new THREE.Vector3().crossVectors(up, dir).normalize();
  const bitangent = new THREE.Vector3().crossVectors(dir, tangent).normalize();

  const tmp = new THREE.Vector3();
  for (let ring = 0; ring < 2; ring++) {
    const p = ring === 0 ? from : to;
    const r = ring === 0 ? rFrom : rTo;
    const s = ring === 0 ? stiffFrom : stiffTo;
    for (let i = 0; i <= radial; i++) {
      const a = (i / radial) * Math.PI * 2;
      const cos = Math.cos(a);
      const sin = Math.sin(a);
      tmp
        .copy(tangent)
        .multiplyScalar(cos * r)
        .addScaledVector(bitangent, sin * r);
      positions.push(p.x + tmp.x, p.y + tmp.y, p.z + tmp.z);
      // Outward normal, ignoring the taper term — the error is under a degree
      // for realistic tapers and saves a normalise per vertex.
      const nx = tangent.x * cos + bitangent.x * sin;
      const ny = tangent.y * cos + bitangent.y * sin;
      const nz = tangent.z * cos + bitangent.z * sin;
      normals.push(nx, ny, nz);
      uvs.push(i / radial, ring === 0 ? 0 : len * 0.35);
      stiffness.push(s);
    }
  }

  const vpr = radial + 1;
  for (let i = 0; i < radial; i++) {
    const a = baseIndex + i;
    const b = a + 1;
    const c = a + vpr;
    const d = c + 1;
    indices.push(a, c, b, b, c, d);
  }
}

/**
 * Recursively grow branches. Returns the tips, which is where leaf clusters go.
 */
function growBranches(target, rng, spec, origin, dir, length, radius, level, radial, tips, stiffBase) {
  if (level > spec.branchLevels || length < 0.35) return;

  const end = new THREE.Vector3().copy(origin).addScaledVector(dir, length);
  // Branches droop under their own weight; without this they read as spokes.
  end.y -= length * 0.12 * level;

  const endRadius = radius * (1 - spec.taper * 0.7);
  const stiffEnd = Math.min(1, stiffBase + 0.3);
  pushLimb(target, origin, end, radius, endRadius, radial, stiffBase, stiffEnd);

  if (level === spec.branchLevels) {
    tips.push({ pos: end.clone(), stiffness: stiffEnd, level });
    return;
  }

  // Sub-branches fan out around the parent direction.
  const childCount = Math.max(2, Math.round(lerpR(rng, [2, 4])));
  const perp = new THREE.Vector3(-dir.z, 0, dir.x).normalize();
  if (perp.lengthSq() < 0.1) perp.set(1, 0, 0);

  for (let i = 0; i < childCount; i++) {
    const spread = lerpR(rng, [0.35, 0.8]);
    const roll = (i / childCount) * Math.PI * 2 + rng() * 1.2;
    const childDir = dir
      .clone()
      .applyAxisAngle(perp, spread * (rng() > 0.5 ? 1 : -1))
      .applyAxisAngle(dir, roll)
      .normalize();
    // Slight upward bias: real branches reach for light.
    childDir.y += 0.14;
    childDir.normalize();

    growBranches(
      target,
      rng,
      spec,
      end,
      childDir,
      length * lerpR(rng, [0.5, 0.72]),
      endRadius * 0.62,
      level + 1,
      Math.max(3, radial - 1),
      tips,
      stiffEnd
    );
  }
}

/**
 * Build one tree's trunk+branch geometry and the transform list for its leaf
 * clusters. LOD controls radial resolution and branch recursion depth.
 */
function buildTreeGeometry(spec, seed, lod = 0) {
  const rng = makeRNG(seed);
  const target = { positions: [], normals: [], uvs: [], stiffness: [], indices: [] };

  const height = lerpR(rng, spec.trunkHeight);
  const baseRadius = lerpR(rng, spec.trunkRadius);
  // A trunk is a near-cylinder seen from one side; 6 sides is already past the
  // point where the silhouette reads as faceted, and LOD2 trees are pixels wide.
  const radial = lod === 0 ? 6 : lod === 1 ? 4 : 3;
  const lean = lerpR(rng, [-spec.lean, spec.lean]);
  const leanDir = rng() * Math.PI * 2;

  // --- trunk: several segments so it can curve -------------------------
  const trunkSegments = lod === 0 ? 6 : 4;
  const tips = [];
  let prev = new THREE.Vector3(0, 0, 0);
  const curveX = Math.cos(leanDir) * lean;
  const curveZ = Math.sin(leanDir) * lean;

  for (let i = 1; i <= trunkSegments; i++) {
    const t = i / trunkSegments;
    const tPrev = (i - 1) / trunkSegments;
    const y = height * t;
    // Lean accelerates with height, plus a small wobble so trunks are not
    // perfectly smooth arcs.
    const wobble = Math.sin(t * 5.0 + seed * 0.01) * baseRadius * 0.35;
    const cur = new THREE.Vector3(
      curveX * y * y * 0.06 + wobble,
      y,
      curveZ * y * y * 0.06 + wobble * 0.7
    );
    const rFrom = baseRadius * (1 - spec.taper * tPrev);
    const rTo = baseRadius * (1 - spec.taper * t);
    // Stiffness rises with height: the base does not move, the crown does.
    pushLimb(target, prev, cur, rFrom, rTo, radial, tPrev * 0.8, t * 0.8);
    prev = cur;
  }

  // Root flare: a wider, very short limb at the base. Small detail, but it is
  // what stops trunks from looking like poles pushed into the dirt.
  if (lod < 2) {
    const flareCount = 5;
    for (let i = 0; i < flareCount; i++) {
      const a = (i / flareCount) * Math.PI * 2 + rng() * 0.5;
      const out = new THREE.Vector3(Math.cos(a), 0, Math.sin(a));
      const rootEnd = out.clone().multiplyScalar(baseRadius * lerpR(rng, [1.6, 3.0]));
      rootEnd.y = -0.35;
      pushLimb(
        target,
        new THREE.Vector3(0, baseRadius * 0.9, 0),
        rootEnd,
        baseRadius * 0.5,
        baseRadius * 0.16,
        Math.max(3, radial - 2),
        0,
        0
      );
    }
  }

  // --- branches ---------------------------------------------------------
  const branchCount = Math.round(lerpR(rng, spec.branchesPerLevel));
  const maxLevel = lod === 0 ? spec.branchLevels : Math.max(1, spec.branchLevels - 1);
  const specLod = { ...spec, branchLevels: maxLevel };

  for (let i = 0; i < branchCount; i++) {
    const t = spec.branchStartFrac + (i / branchCount) * (1 - spec.branchStartFrac);
    const y = height * t;
    // Golden-angle phyllotaxis gives natural, non-repeating radial spacing.
    const a = i * 2.399963 + rng() * 0.4;
    const origin = new THREE.Vector3(
      curveX * y * y * 0.06,
      y,
      curveZ * y * y * 0.06
    );
    const outward = new THREE.Vector3(Math.cos(a), 0, Math.sin(a));

    // Conic species keep branches near-horizontal and shorten toward the top;
    // round species angle upward and peak in the middle.
    let angle;
    let lengthScale;
    if (spec.canopyShape === 'conic') {
      angle = lerpR(rng, spec.branchAngle);
      lengthScale = 1 - t * 0.72;
    } else if (spec.canopyShape === 'oval') {
      angle = lerpR(rng, spec.branchAngle) * (1 - t * 0.3);
      lengthScale = Math.sin(t * Math.PI) * 0.7 + 0.5;
    } else {
      angle = lerpR(rng, spec.branchAngle) * (1 - t * 0.45);
      lengthScale = Math.sin(t * Math.PI * 0.8) * 0.6 + 0.6;
    }

    const dir = outward
      .clone()
      .multiplyScalar(Math.sin(angle))
      .add(new THREE.Vector3(0, Math.cos(angle), 0))
      .normalize();

    const len = height * lerpR(rng, spec.branchLength) * lengthScale;
    const rad = baseRadius * (1 - spec.taper * t) * 0.42;
    growBranches(target, rng, specLod, origin, dir, len, rad, 1, radial, tips, t * 0.8);
  }

  // Crown tip: conic species need foliage at the very top or they look decapitated.
  if (spec.canopyShape === 'conic') {
    tips.push({ pos: new THREE.Vector3(prev.x, prev.y + 0.4, prev.z), stiffness: 1.0, level: 1 });
  }

  const geom = new THREE.BufferGeometry();
  geom.setAttribute('position', new THREE.Float32BufferAttribute(target.positions, 3));
  geom.setAttribute('normal', new THREE.Float32BufferAttribute(target.normals, 3));
  geom.setAttribute('uv', new THREE.Float32BufferAttribute(target.uvs, 2));
  geom.setAttribute('aStiffness', new THREE.Float32BufferAttribute(target.stiffness, 1));
  geom.setIndex(target.indices);
  geom.computeBoundingSphere();

  return { geom, tips, height, baseRadius, rng };
}

/**
 * Build the leaf canopy as camera-facing-ish cross quads at branch tips.
 *
 * Cross-quads (two perpendicular planes) rather than true billboards: they hold
 * up under a moving camera without per-frame CPU work, and at canopy density
 * the difference is invisible.
 */
function buildCanopyGeometry(spec, tips, rng, lod) {
  const positions = [];
  const normals = [];
  const uvs = [];
  const stiffness = [];
  const indices = [];
  const colorVar = [];

  const clusterCount = Math.min(
    tips.length,
    Math.round(lerpR(rng, spec.leafClusters) * (lod === 0 ? 1 : lod === 1 ? 0.6 : 0.3))
  );

  // Spread selected tips across the whole list rather than taking a prefix, so
  // reduced LODs keep the canopy shape instead of clumping.
  const stride = Math.max(1, Math.floor(tips.length / Math.max(1, clusterCount)));

  for (let i = 0, used = 0; i < tips.length && used < clusterCount; i += stride, used++) {
    const tip = tips[i];
    const size = lerpR(rng, spec.leafSize);
    const planes = lod === 0 ? 3 : lod === 1 ? 2 : 1;
    // Per-cluster brightness variation stops the canopy reading as one flat colour.
    const shade = 0.75 + rng() * 0.5;

    for (let p = 0; p < planes; p++) {
      const yaw = (p / planes) * Math.PI + rng() * 0.5;
      const pitch = (rng() - 0.5) * 0.7;
      const q = new THREE.Quaternion().setFromEuler(new THREE.Euler(pitch, yaw, rng() * 0.4));

      const base = positions.length / 3;
      const hw = size * 0.5;
      const corners = [
        new THREE.Vector3(-hw, -hw, 0),
        new THREE.Vector3(hw, -hw, 0),
        new THREE.Vector3(-hw, hw, 0),
        new THREE.Vector3(hw, hw, 0),
      ];
      const nrm = new THREE.Vector3(0, 0, 1).applyQuaternion(q);

      for (let c = 0; c < 4; c++) {
        const v = corners[c].applyQuaternion(q).add(tip.pos);
        positions.push(v.x, v.y, v.z);
        // Normals biased upward: foliage lit from above reads better than
        // physically-correct quad normals, which flicker as quads face away.
        normals.push(nrm.x * 0.4, Math.abs(nrm.y) * 0.3 + 0.85, nrm.z * 0.4);
        uvs.push(c === 1 || c === 3 ? 1 : 0, c >= 2 ? 1 : 0);
        stiffness.push(tip.stiffness);
        colorVar.push(shade);
      }
      indices.push(base, base + 1, base + 2, base + 2, base + 1, base + 3);
    }
  }

  const geom = new THREE.BufferGeometry();
  geom.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geom.setAttribute('normal', new THREE.Float32BufferAttribute(normals, 3));
  geom.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  geom.setAttribute('aStiffness', new THREE.Float32BufferAttribute(stiffness, 1));
  geom.setAttribute('aShade', new THREE.Float32BufferAttribute(colorVar, 1));
  geom.setIndex(indices);
  geom.computeBoundingSphere();
  return geom;
}

/** Shared bark material per species, tinted from the species definition. */
const barkMaterials = new Map();
function getBarkMaterial(spec) {
  if (barkMaterials.has(spec.name)) return barkMaterials.get(spec.name);
  const tex = barkTextures(512);
  const mat = new THREE.MeshStandardMaterial({
    map: tex.map,
    normalMap: tex.normalMap,
    roughnessMap: tex.roughnessMap,
    color: new THREE.Color(spec.barkTint),
    roughness: 0.92,
    metalness: 0.0,
  });
  mat.map.repeat.set(2, 1);
  // Trunks bend far less than foliage; the stiffness attribute supplies the
  // top-heavy falloff.
  applyWind(mat, {
    flex: 0.16,
    stiffnessExpr: 'aStiffness',
    phaseExpr: 'windHash(vec2(instanceMatrix[3][0], instanceMatrix[3][2]))',
  });
  mat.onBeforeCompile = wrapWithAttribute(mat.onBeforeCompile, 'attribute float aStiffness;');
  barkMaterials.set(spec.name, mat);
  return mat;
}

/** Shared foliage material per species. */
const leafMaterials = new Map();
function getLeafMaterial(spec, seed) {
  const key = spec.name;
  if (leafMaterials.has(key)) return leafMaterials.get(key);
  const tex = leafClusterTexture(256, seed, spec.leafHue);
  const mat = new THREE.MeshStandardMaterial({
    map: tex,
    alphaTest: 0.42, // cheaper and sorts correctly, unlike blended transparency
    side: THREE.DoubleSide,
    roughness: 0.86,
    metalness: 0.0,
    // Foliage lit only from the front reads as cardboard; a little emissive
    // keyed off the map fakes the translucency of a backlit leaf.
    emissive: new THREE.Color(spec.leafHue * 0.6, 0.35, 0.12),
    emissiveIntensity: 0.055,
  });
  applyWind(mat, {
    flex: spec.leafFlex,
    stiffnessExpr: 'aStiffness',
    phaseExpr: 'windHash(vec2(instanceMatrix[3][0], instanceMatrix[3][2]))',
  });
  mat.onBeforeCompile = wrapWithAttribute(
    mat.onBeforeCompile,
    'attribute float aStiffness;\nattribute float aShade;',
    'diffuseColor.rgb *= aShade;'
  );
  leafMaterials.set(key, mat);
  return mat;
}

/**
 * Compose an extra attribute declaration (and optional fragment tweak) onto an
 * existing onBeforeCompile hook. Keeps the wind patch and the per-species patch
 * independent instead of forcing one giant hook.
 */
function wrapWithAttribute(prevHook, attributeDecl, fragmentInject) {
  return function (shader, renderer) {
    if (prevHook) prevHook.call(this, shader, renderer);
    shader.vertexShader = attributeDecl + '\n' + shader.vertexShader;
    if (fragmentInject) {
      shader.vertexShader = shader.vertexShader
        .replace('#include <common>', '#include <common>\nvarying float vShade;')
        .replace('#include <begin_vertex>', '#include <begin_vertex>\nvShade = aShade;');
      // Inject at <color_fragment>: that is where diffuseColor is established
      // and still in scope. Later hooks like <dithering_fragment> only have
      // gl_FragColor, so a diffuseColor write there would not compile.
      shader.fragmentShader = shader.fragmentShader
        .replace('#include <common>', '#include <common>\nvarying float vShade;')
        .replace(
          '#include <color_fragment>',
          `#include <color_fragment>\n${fragmentInject.replace(/aShade/g, 'vShade')}`
        );
    }
  };
}

/**
 * Build every tree variant up front. Called once at load.
 * @returns {Map<string, Array<{trunk, canopy, height, radius}>>}
 */
export function buildTreeLibrary(variantsPerSpecies = 4, lodCount = 3) {
  const library = new Map();

  for (const spec of Object.values(SPECIES)) {
    const variants = [];
    for (let v = 0; v < variantsPerSpecies; v++) {
      const seed = 9001 + v * 733 + spec.name.length * 31;
      const lods = [];
      for (let lod = 0; lod < lodCount; lod++) {
        // Same seed across LODs so a tree keeps its identity as it swaps.
        const { geom, tips, height, baseRadius, rng } = buildTreeGeometry(spec, seed, lod);
        const canopy = buildCanopyGeometry(spec, tips, rng, lod);
        lods.push({ trunk: geom, canopy, height, radius: baseRadius });
      }
      variants.push({
        lods,
        height: lods[0].height,
        radius: lods[0].radius,
        species: spec.name,
      });
    }
    library.set(spec.name, {
      spec,
      variants,
      barkMaterial: getBarkMaterial(spec),
      leafMaterial: getLeafMaterial(spec, 9001 + spec.name.length * 17),
      barkDepth: makeWindDepthMaterial({
        flex: 0.16,
        stiffnessExpr: 'aStiffness',
        attributes: 'attribute float aStiffness;',
      }),
      leafDepth: makeWindDepthMaterial({
        flex: spec.leafFlex,
        stiffnessExpr: 'aStiffness',
        attributes: 'attribute float aStiffness;',
        alphaMap: getLeafMaterial(spec, 9001 + spec.name.length * 17).map,
        alphaTest: 0.42,
      }),
    });
  }

  return library;
}

/**
 * Build a fallen log geometry — a bent, mossy cylinder. Used sparsely; a few
 * fallen trees do more for "this forest has a history" than any other prop.
 */
export function buildFallenLog(seed = 1234) {
  const rng = makeRNG(seed);
  const target = { positions: [], normals: [], uvs: [], stiffness: [], indices: [] };
  const length = 6 + rng() * 9;
  const radius = 0.35 + rng() * 0.5;
  const segments = 5;

  let prev = new THREE.Vector3(0, radius, 0);
  for (let i = 1; i <= segments; i++) {
    const t = i / segments;
    // Gentle S-curve: a dead straight log looks manufactured.
    const cur = new THREE.Vector3(
      length * t,
      radius + Math.sin(t * 2.4) * radius * 0.5,
      Math.sin(t * 3.1 + rng()) * radius * 1.5
    );
    pushLimb(target, prev, cur, radius * (1 - t * 0.28), radius * (1 - (t + 0.2) * 0.28), 7, 0, 0);
    prev = cur;
  }

  // A couple of broken stubs where branches snapped off.
  const stubs = 2 + Math.floor(rng() * 3);
  for (let i = 0; i < stubs; i++) {
    const t = 0.2 + rng() * 0.6;
    const origin = new THREE.Vector3(length * t, radius, Math.sin(t * 3.1) * radius * 1.5);
    const dir = new THREE.Vector3(rng() - 0.5, rng() * 0.8 + 0.2, rng() - 0.5).normalize();
    const end = origin.clone().addScaledVector(dir, 0.5 + rng() * 1.1);
    pushLimb(target, origin, end, radius * 0.3, radius * 0.15, 5, 0, 0);
  }

  const geom = new THREE.BufferGeometry();
  geom.setAttribute('position', new THREE.Float32BufferAttribute(target.positions, 3));
  geom.setAttribute('normal', new THREE.Float32BufferAttribute(target.normals, 3));
  geom.setAttribute('uv', new THREE.Float32BufferAttribute(target.uvs, 2));
  geom.setIndex(target.indices);
  geom.computeBoundingSphere();
  return geom;
}

/** Exposed stump builder — reuses the trunk path at very short height. */
export function buildStump(seed = 555) {
  const rng = makeRNG(seed);
  const target = { positions: [], normals: [], uvs: [], stiffness: [], indices: [] };
  const r = 0.5 + rng() * 0.6;
  const h = 0.6 + rng() * 1.2;
  pushLimb(target, new THREE.Vector3(0, 0, 0), new THREE.Vector3(0, h, 0), r, r * 0.86, 8, 0, 0);
  // Root spurs radiating out, half-buried.
  const roots = 5 + Math.floor(rng() * 3);
  for (let i = 0; i < roots; i++) {
    const a = (i / roots) * Math.PI * 2 + rng() * 0.4;
    const end = new THREE.Vector3(Math.cos(a) * r * 2.6, -0.25, Math.sin(a) * r * 2.6);
    pushLimb(target, new THREE.Vector3(0, r * 0.5, 0), end, r * 0.4, r * 0.12, 5, 0, 0);
  }
  const geom = new THREE.BufferGeometry();
  geom.setAttribute('position', new THREE.Float32BufferAttribute(target.positions, 3));
  geom.setAttribute('normal', new THREE.Float32BufferAttribute(target.normals, 3));
  geom.setAttribute('uv', new THREE.Float32BufferAttribute(target.uvs, 2));
  geom.setIndex(target.indices);
  geom.computeBoundingSphere();
  return geom;
}
