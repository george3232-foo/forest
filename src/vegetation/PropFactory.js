import * as THREE from 'three';
import { makeRNG } from '../core/Noise.js';
import { rockTextures, mossTexture, fernTexture, softSprite } from '../assets/ProceduralTextures.js';
import { applyWind } from '../shaders/Wind.js';

/**
 * Small-prop geometry: rocks, mushrooms, ferns, sticks, flowers.
 *
 * These are what stop the forest floor from reading as a texture. Each returns
 * plain BufferGeometry so the scatter system can instance them.
 */

/**
 * Irregular rock built by displacing an icosphere.
 *
 * Icosahedron rather than a sphere: uniform triangle sizes mean the noise
 * displacement produces even facets instead of pinching at the poles.
 */
export function buildRock(seed = 1, detail = 1, scale = 1) {
  const rng = makeRNG(seed);
  const geom = new THREE.IcosahedronGeometry(scale, detail);
  const pos = geom.attributes.position;
  const v = new THREE.Vector3();

  // Three anisotropic axes so rocks are slabby, not spherical.
  const sx = 0.7 + rng() * 0.9;
  const sy = 0.45 + rng() * 0.7;
  const sz = 0.7 + rng() * 0.9;
  const bumpFreq = 1.6 + rng() * 2.4;
  const bumpAmp = 0.16 + rng() * 0.24;

  for (let i = 0; i < pos.count; i++) {
    v.fromBufferAttribute(pos, i);
    const n = v.clone().normalize();
    // Sum of sines standing in for noise — cheap, and rocks are forgiving.
    const d =
      Math.sin(n.x * bumpFreq * 3.1 + seed) *
        Math.cos(n.y * bumpFreq * 2.7 + seed * 0.7) *
        Math.sin(n.z * bumpFreq * 3.5) *
        bumpAmp +
      Math.sin(n.x * 7.3 + n.y * 5.1) * bumpAmp * 0.35;
    v.multiplyScalar(1 + d);
    v.x *= sx;
    v.y *= sy;
    v.z *= sz;
    // Flatten the underside: rocks sit in the ground, not on it.
    if (v.y < 0) v.y *= 0.45;
    pos.setXYZ(i, v.x, v.y, v.z);
  }

  geom.computeVertexNormals();
  geom.computeBoundingSphere();
  return geom;
}

/** Cliff-scale boulder: same idea, more detail and a stronger vertical bias. */
export function buildBoulder(seed = 7, scale = 4) {
  const geom = buildRock(seed, 2, scale);
  const pos = geom.attributes.position;
  const v = new THREE.Vector3();
  for (let i = 0; i < pos.count; i++) {
    v.fromBufferAttribute(pos, i);
    // Shear the upper half so boulders lean rather than sit symmetric.
    if (v.y > 0) v.x += v.y * 0.22;
    pos.setXYZ(i, v.x, v.y, v.z);
  }
  geom.computeVertexNormals();
  geom.computeBoundingSphere();
  return geom;
}

/**
 * Mushroom: stem plus cap, merged into one buffer.
 *
 * Segment counts are deliberately tiny. A mushroom is a few centimetres across
 * and there are thousands of them; at that screen size the difference between a
 * 6-sided and a 20-sided cap is invisible, but the triangle cost is not —
 * this geometry is instanced into the tens of thousands.
 */
export function buildMushroom(seed = 3) {
  const rng = makeRNG(seed);
  // Real forest mushrooms are 2–9cm across the cap. Going wider reads as a
  // prop rather than a mushroom and quietly destroys the scene's sense of
  // scale, since the player calibrates size against familiar small objects.
  const capR = 0.025 + rng() * 0.065;
  const stemH = 0.05 + rng() * 0.1;
  const stemR = capR * (0.18 + rng() * 0.16);

  const stem = new THREE.CylinderGeometry(stemR * 0.8, stemR, stemH, 5, 1, true);
  stem.translate(0, stemH * 0.5, 0);

  // Sphere sliced to a dome makes a better cap than a cone: the rounded edge
  // catches light the way a real cap does.
  const cap = new THREE.SphereGeometry(capR, 7, 3, 0, Math.PI * 2, 0, Math.PI * 0.52);
  cap.scale(1, 0.62 + rng() * 0.4, 1);
  cap.translate(0, stemH, 0);

  const merged = mergeGeometries([stem, cap]);
  stem.dispose();
  cap.dispose();
  merged.computeBoundingSphere();
  return merged;
}

/** Fern: a rosette of textured quads angled outward from a common base. */
export function buildFern(seed = 11) {
  const rng = makeRNG(seed);
  const fronds = 5 + Math.floor(rng() * 4);
  const geoms = [];
  for (let i = 0; i < fronds; i++) {
    const h = 0.55 + rng() * 0.7;
    const w = h * (0.5 + rng() * 0.25);
    const plane = new THREE.PlaneGeometry(w, h, 1, 3);
    plane.translate(0, h * 0.5, 0);
    // Arch each frond outward from vertical.
    const tilt = 0.3 + rng() * 0.55;
    const yaw = (i / fronds) * Math.PI * 2 + rng() * 0.5;
    plane.rotateX(-tilt);
    plane.rotateY(yaw);
    plane.translate(Math.cos(yaw) * 0.06, 0, Math.sin(yaw) * 0.06);
    geoms.push(plane);
  }
  const merged = mergeGeometries(geoms);
  geoms.forEach((g) => g.dispose());

  // Stiffness attribute drives the wind shader: 0 at the base, 1 at the tip.
  const pos = merged.attributes.position;
  const stiff = new Float32Array(pos.count);
  let maxY = 0;
  for (let i = 0; i < pos.count; i++) maxY = Math.max(maxY, pos.getY(i));
  for (let i = 0; i < pos.count; i++) stiff[i] = maxY > 0 ? pos.getY(i) / maxY : 0;
  merged.setAttribute('aStiffness', new THREE.BufferAttribute(stiff, 1));
  merged.computeBoundingSphere();
  return merged;
}

/** Grass tuft: a few crossed blades, used where full GPU grass is too dense. */
export function buildGrassTuft(seed = 21) {
  const rng = makeRNG(seed);
  const blades = 3 + Math.floor(rng() * 3);
  const geoms = [];
  for (let i = 0; i < blades; i++) {
    const h = 0.3 + rng() * 0.45;
    const plane = new THREE.PlaneGeometry(0.09, h, 1, 2);
    plane.translate(0, h * 0.5, 0);
    plane.rotateY((i / blades) * Math.PI + rng() * 0.6);
    plane.rotateZ((rng() - 0.5) * 0.4);
    plane.translate((rng() - 0.5) * 0.14, 0, (rng() - 0.5) * 0.14);
    geoms.push(plane);
  }
  const merged = mergeGeometries(geoms);
  geoms.forEach((g) => g.dispose());
  const pos = merged.attributes.position;
  const stiff = new Float32Array(pos.count);
  let maxY = 0;
  for (let i = 0; i < pos.count; i++) maxY = Math.max(maxY, pos.getY(i));
  for (let i = 0; i < pos.count; i++) stiff[i] = maxY > 0 ? pos.getY(i) / maxY : 0;
  merged.setAttribute('aStiffness', new THREE.BufferAttribute(stiff, 1));
  return merged;
}

/**
 * Twig / fallen branch: a thin bent cylinder lying on the ground.
 *
 * 3 radial sides and 3 length segments. A twig is a couple of centimetres
 * thick; any more resolution is triangles spent on something the player reads
 * as a dark line on the ground.
 */
export function buildStick(seed = 31) {
  const rng = makeRNG(seed);
  const len = 0.4 + rng() * 1.1;
  const r = 0.015 + rng() * 0.035;
  const curve = new THREE.CatmullRomCurve3([
    new THREE.Vector3(0, 0, 0),
    new THREE.Vector3(len * 0.35, r * (rng() * 2), (rng() - 0.5) * 0.1),
    new THREE.Vector3(len * 0.7, r * (rng() * 1.5), (rng() - 0.5) * 0.15),
    new THREE.Vector3(len, 0, (rng() - 0.5) * 0.2),
  ]);
  const geom = new THREE.TubeGeometry(curve, 3, r, 3, false);
  geom.translate(-len * 0.5, r, 0);
  geom.computeBoundingSphere();
  return geom;
}

/** Small wildflower: a stem with a few petal quads. */
export function buildFlower(seed = 41) {
  const rng = makeRNG(seed);
  const h = 0.18 + rng() * 0.25;
  const stem = new THREE.CylinderGeometry(0.006, 0.009, h, 4, 1);
  stem.translate(0, h * 0.5, 0);
  const geoms = [stem];
  const petals = 4 + Math.floor(rng() * 3);
  for (let i = 0; i < petals; i++) {
    const p = new THREE.PlaneGeometry(0.055, 0.075);
    p.translate(0, 0.035, 0);
    p.rotateX(-0.9);
    p.rotateY((i / petals) * Math.PI * 2);
    p.translate(0, h, 0);
    geoms.push(p);
  }
  const merged = mergeGeometries(geoms);
  geoms.forEach((g) => g.dispose());
  const pos = merged.attributes.position;
  const stiff = new Float32Array(pos.count);
  for (let i = 0; i < pos.count; i++) stiff[i] = Math.min(1, pos.getY(i) / h);
  merged.setAttribute('aStiffness', new THREE.BufferAttribute(stiff, 1));
  return merged;
}

/** Exposed root arch: a low hoop of wood breaking the ground surface. */
export function buildRootArch(seed = 51) {
  const rng = makeRNG(seed);
  const r = 0.5 + rng() * 0.9;
  const curve = new THREE.CatmullRomCurve3([
    new THREE.Vector3(-r, -0.15, 0),
    new THREE.Vector3(-r * 0.4, 0.16 + rng() * 0.14, (rng() - 0.5) * 0.2),
    new THREE.Vector3(r * 0.4, 0.14 + rng() * 0.12, (rng() - 0.5) * 0.2),
    new THREE.Vector3(r, -0.15, 0),
  ]);
  const geom = new THREE.TubeGeometry(curve, 8, 0.05 + rng() * 0.06, 5, false);
  geom.computeBoundingSphere();
  return geom;
}

/**
 * Measure a geometry's horizontal footprint, in local units.
 *
 * Returns the radius of the smallest circle on the XZ plane that contains the
 * geometry, ignoring height entirely. This is the right measure for cylinder
 * collision: a bounding *sphere* radius is inflated by tall thin geometry (a
 * 10m fallen log reports ~7 units of radius while occupying under a metre of
 * ground), which makes sphere radius useless as a collision proxy.
 *
 * Collision radii were previously hand-written constants unrelated to the
 * meshes they were meant to bound — boulders had a 7.4m visual radius against
 * 3.08m of collision, so the player walked through four metres of solid rock.
 * Deriving the number from the vertices means the two can never drift apart
 * again, however the geometry is later retuned.
 */
export function footprintRadius(geometry) {
  const pos = geometry.attributes.position;
  if (pos.count === 0) return 0;

  // Measured about the geometry's own XZ centre, not its origin. Not every
  // builder centres its output — buildFallenLog runs from x=0 to x=length — and
  // measuring from the origin then reports a radius covering the whole span
  // plus the offset, roughly double the true extent.
  let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i);
    const z = pos.getZ(i);
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (z < minZ) minZ = z;
    if (z > maxZ) maxZ = z;
  }
  const cx = (minX + maxX) * 0.5;
  const cz = (minZ + maxZ) * 0.5;

  let maxSq = 0;
  for (let i = 0; i < pos.count; i++) {
    const dx = pos.getX(i) - cx;
    const dz = pos.getZ(i) - cz;
    const dSq = dx * dx + dz * dz;
    if (dSq > maxSq) maxSq = dSq;
  }
  return Math.sqrt(maxSq);
}

/**
 * Minimal geometry merge.
 *
 * three.js ships BufferGeometryUtils.mergeGeometries, but it requires every
 * input to share an identical attribute set. Ours deliberately differ (some
 * carry aStiffness, some do not), so a small local merge over the common
 * attributes is simpler than normalising every input first.
 */
export function mergeGeometries(geometries) {
  let vertexCount = 0;
  let indexCount = 0;
  for (const g of geometries) {
    vertexCount += g.attributes.position.count;
    indexCount += g.index ? g.index.count : g.attributes.position.count;
  }

  const positions = new Float32Array(vertexCount * 3);
  const normals = new Float32Array(vertexCount * 3);
  const uvs = new Float32Array(vertexCount * 2);
  const indices = vertexCount > 65535 ? new Uint32Array(indexCount) : new Uint16Array(indexCount);

  let vOff = 0;
  let iOff = 0;
  for (const g of geometries) {
    const p = g.attributes.position;
    const n = g.attributes.normal;
    const u = g.attributes.uv;
    positions.set(p.array.subarray(0, p.count * 3), vOff * 3);
    if (n) normals.set(n.array.subarray(0, n.count * 3), vOff * 3);
    if (u) uvs.set(u.array.subarray(0, u.count * 2), vOff * 2);

    if (g.index) {
      const gi = g.index.array;
      for (let i = 0; i < gi.length; i++) indices[iOff + i] = gi[i] + vOff;
      iOff += gi.length;
    } else {
      for (let i = 0; i < p.count; i++) indices[iOff + i] = i + vOff;
      iOff += p.count;
    }
    vOff += p.count;
  }

  const out = new THREE.BufferGeometry();
  out.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  out.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
  out.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
  out.setIndex(new THREE.BufferAttribute(indices, 1));
  if (!geometries.some((g) => g.attributes.normal)) out.computeVertexNormals();
  return out;
}

/** Materials shared across every prop instance, built once. */
export function createPropMaterials() {
  const rock = rockTextures(512);
  const moss = mossTexture(256);
  const fern = fernTexture(256);

  const rockMat = new THREE.MeshStandardMaterial({
    map: rock.map,
    normalMap: rock.normalMap,
    roughnessMap: rock.roughnessMap,
    roughness: 0.94,
    metalness: 0.02,
  });
  rockMat.map.repeat.set(1.4, 1.4);

  const woodMat = new THREE.MeshStandardMaterial({
    color: 0x5a4633,
    roughness: 0.95,
    metalness: 0,
  });

  const mossyWoodMat = new THREE.MeshStandardMaterial({
    map: moss,
    color: 0x8a9a6a,
    roughness: 0.98,
    metalness: 0,
  });

  const fernMat = new THREE.MeshStandardMaterial({
    map: fern,
    alphaTest: 0.35,
    side: THREE.DoubleSide,
    roughness: 0.88,
    metalness: 0,
    emissive: new THREE.Color(0.05, 0.11, 0.03),
    emissiveIntensity: 0.4,
  });
  applyWind(fernMat, { flex: 1.5, stiffnessExpr: 'aStiffness' });
  patchAttribute(fernMat, 'attribute float aStiffness;');

  const grassTuftMat = new THREE.MeshStandardMaterial({
    color: 0x5a7d33,
    alphaTest: 0.3,
    side: THREE.DoubleSide,
    roughness: 0.9,
    metalness: 0,
  });
  applyWind(grassTuftMat, { flex: 1.8, stiffnessExpr: 'aStiffness' });
  patchAttribute(grassTuftMat, 'attribute float aStiffness;');

  const mushroomMat = new THREE.MeshStandardMaterial({
    color: 0xd8c4a0,
    roughness: 0.7,
    metalness: 0,
    // Faint glow: mushrooms in shadow otherwise vanish entirely under a low sun.
    emissive: new THREE.Color(0.12, 0.09, 0.06),
    emissiveIntensity: 0.3,
  });

  const flowerMat = new THREE.MeshStandardMaterial({
    color: 0xe8e2d0,
    side: THREE.DoubleSide,
    roughness: 0.8,
    metalness: 0,
    emissive: new THREE.Color(0.14, 0.13, 0.1),
    emissiveIntensity: 0.35,
  });
  applyWind(flowerMat, { flex: 1.4, stiffnessExpr: 'aStiffness' });
  patchAttribute(flowerMat, 'attribute float aStiffness;');

  return { rockMat, woodMat, mossyWoodMat, fernMat, grassTuftMat, mushroomMat, flowerMat };
}

/** Prepend an attribute declaration to a material's existing vertex shader hook. */
function patchAttribute(material, decl) {
  const prev = material.onBeforeCompile;
  material.onBeforeCompile = function (shader, renderer) {
    if (prev) prev.call(this, shader, renderer);
    shader.vertexShader = decl + '\n' + shader.vertexShader;
  };
}
