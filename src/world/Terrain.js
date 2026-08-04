import * as THREE from 'three';
import { CONFIG } from '../core/Config.js';
import { createTerrainMaterial } from './TerrainMaterial.js';
import { clamp, smoothstep } from '../core/Noise.js';

/**
 * Chunked terrain with distance-based LOD and streaming.
 *
 * Chunks are square tiles built on demand around the player and released when
 * they fall outside the view radius. Each chunk picks a vertex density from its
 * distance to the camera, so distant ground costs a fraction of near ground.
 *
 * Two details that are easy to skip and expensive to omit:
 *
 *  1. Skirts. Neighbouring chunks at different LODs do not share edge vertices,
 *     which opens hairline cracks you can see the sky through. Rather than
 *     stitching index buffers per LOD pair, each chunk drops a vertical skirt
 *     from its border. Cheap, robust, invisible.
 *
 *  2. Shared geometry templates. Chunks at the same LOD share an index buffer
 *     and UV layout; only positions, normals and colours differ. Rebuilding
 *     indices per chunk would dominate the build cost.
 */

const LOD_LEVELS = [
  { maxDistChunks: 1.5, div: 1 }, // full density
  { maxDistChunks: 2.5, div: 2 },
  { maxDistChunks: 4.0, div: 4 },
  { maxDistChunks: Infinity, div: 8 },
];

/** Cache of index buffers keyed by segment count. */
const indexCache = new Map();

/**
 * Build indices for a (segments+1)^2 vertex grid plus a skirt ring.
 * The skirt vertices are appended after the grid, one per border vertex.
 */
function getIndices(segments) {
  const key = segments;
  if (indexCache.has(key)) return indexCache.get(key);

  const vpr = segments + 1; // vertices per row
  const indices = [];

  // Main surface.
  for (let z = 0; z < segments; z++) {
    for (let x = 0; x < segments; x++) {
      const a = z * vpr + x;
      const b = a + 1;
      const c = a + vpr;
      const d = c + 1;
      indices.push(a, c, b, b, c, d);
    }
  }

  // Skirt: border vertices are duplicated below the surface and stitched.
  // Border order must match buildSkirtMap() below.
  const gridCount = vpr * vpr;
  let skirtIdx = gridCount;
  const border = [];
  for (let x = 0; x < vpr; x++) border.push(x); // north edge
  for (let z = 1; z < vpr; z++) border.push(z * vpr + (vpr - 1)); // east
  for (let x = vpr - 2; x >= 0; x--) border.push((vpr - 1) * vpr + x); // south
  for (let z = vpr - 2; z >= 1; z--) border.push(z * vpr); // west

  for (let i = 0; i < border.length; i++) {
    const cur = border[i];
    const next = border[(i + 1) % border.length];
    const curSkirt = skirtIdx + i;
    const nextSkirt = skirtIdx + ((i + 1) % border.length);
    indices.push(cur, curSkirt, next, next, curSkirt, nextSkirt);
  }

  const result = {
    indices: new Uint32Array(indices),
    border,
    gridCount,
    total: gridCount + border.length,
  };
  indexCache.set(key, result);
  return result;
}

class Chunk {
  constructor(cx, cz, lodDiv) {
    this.cx = cx;
    this.cz = cz;
    this.lodDiv = lodDiv;
    this.mesh = null;
    this.key = `${cx},${cz}`;
    this.lastUsed = 0;
  }
}

export class Terrain {
  /**
   * @param {THREE.Scene} scene
   * @param {import('./WorldSampler.js').WorldSampler} sampler
   * @param {object} quality active quality tier
   */
  constructor(scene, sampler, quality) {
    this.scene = scene;
    this.sampler = sampler;
    this.quality = quality;
    this.chunkSize = CONFIG.chunk.size;
    this.baseSegments = CONFIG.chunk.segments;
    this.viewDistance = quality.viewDistance;

    this.material = createTerrainMaterial();
    this.chunks = new Map();
    /** Chunks whose geometry is queued for build, to spread cost over frames. */
    this.buildQueue = [];
    this.group = new THREE.Group();
    this.group.name = 'Terrain';
    scene.add(this.group);

    /** Notified when a chunk finishes building, so scatter can populate it. */
    this.onChunkBuilt = null;
    this.onChunkReleased = null;

    this._frame = 0;
  }

  chunkKeyFor(x, z) {
    return `${Math.floor(x / this.chunkSize)},${Math.floor(z / this.chunkSize)}`;
  }

  /** Pick a LOD divisor from chunk-space distance to the camera. */
  lodFor(distChunks) {
    for (const level of LOD_LEVELS) {
      if (distChunks <= level.maxDistChunks) return level.div;
    }
    return 8;
  }

  /**
   * Build a chunk's geometry. Synchronous but bounded: at the coarsest LOD this
   * is a few hundred vertices, at the finest a few thousand. The streaming loop
   * limits how many run per frame.
   */
  buildGeometry(cx, cz, lodDiv) {
    const segments = Math.max(4, Math.floor(this.baseSegments / lodDiv));
    const { indices, border, gridCount, total } = getIndices(segments);

    const positions = new Float32Array(total * 3);
    const normals = new Float32Array(total * 3);
    const uvs = new Float32Array(total * 2);
    const colors = new Float32Array(total * 3);

    const size = this.chunkSize;
    const originX = cx * size;
    const originZ = cz * size;
    const step = size / segments;
    const vpr = segments + 1;
    const nrm = { x: 0, y: 1, z: 0 };

    let minY = Infinity;
    let maxY = -Infinity;

    for (let z = 0; z <= segments; z++) {
      for (let x = 0; x <= segments; x++) {
        const i = z * vpr + x;
        const wx = originX + x * step;
        const wz = originZ + z * step;
        const h = this.sampler.height(wx, wz);

        positions[i * 3] = wx - originX;
        positions[i * 3 + 1] = h;
        positions[i * 3 + 2] = wz - originZ;

        // Sample the normal at the same scale as the mesh so shading matches
        // the silhouette; using a fixed epsilon makes coarse LODs look bumpy.
        this.sampler.normal(wx, wz, Math.max(0.6, step * 0.5), nrm);
        normals[i * 3] = nrm.x;
        normals[i * 3 + 1] = nrm.y;
        normals[i * 3 + 2] = nrm.z;

        uvs[i * 2] = x / segments;
        uvs[i * 2 + 1] = z / segments;

        // Vertex colour channels feed the terrain shader:
        //   r = temperature tint, g = moss/moisture mask, b = wetness darkening
        const moisture = this.sampler.moisture(wx, wz);
        const temp = this.sampler.temperature(wx, wz);
        const river = this.sampler.riverField(wx, wz);
        const wet = 1 - smoothstep(0.0, 0.25, river);
        colors[i * 3] = temp;
        colors[i * 3 + 1] = clamp(moisture * 1.15, 0, 1);
        colors[i * 3 + 2] = clamp(wet + (h < 0.6 ? 0.35 : 0), 0, 1);

        if (h < minY) minY = h;
        if (h > maxY) maxY = h;
      }
    }

    // Skirt vertices: copy each border vertex and drop it. Depth scales with
    // LOD because coarser chunks deviate further from the true surface.
    const skirtDepth = 3.0 + lodDiv * 2.5;
    for (let i = 0; i < border.length; i++) {
      const src = border[i];
      const dst = gridCount + i;
      positions[dst * 3] = positions[src * 3];
      positions[dst * 3 + 1] = positions[src * 3 + 1] - skirtDepth;
      positions[dst * 3 + 2] = positions[src * 3 + 2];
      // Point skirt normals outward-ish; they are barely visible but should not
      // read as black.
      normals[dst * 3] = normals[src * 3];
      normals[dst * 3 + 1] = 0.2;
      normals[dst * 3 + 2] = normals[src * 3 + 2];
      uvs[dst * 2] = uvs[src * 2];
      uvs[dst * 2 + 1] = uvs[src * 2 + 1];
      colors[dst * 3] = colors[src * 3];
      colors[dst * 3 + 1] = colors[src * 3 + 1];
      colors[dst * 3 + 2] = colors[src * 3 + 2];
    }

    const geom = new THREE.BufferGeometry();
    geom.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    geom.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
    geom.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
    geom.setAttribute('color', new THREE.BufferAttribute(colors, 3));
    geom.setIndex(new THREE.BufferAttribute(indices, 1));

    // Explicit bounds skip a full vertex pass and keep the skirt from inflating
    // the sphere, which would weaken frustum culling.
    geom.boundingBox = new THREE.Box3(
      new THREE.Vector3(0, minY - skirtDepth, 0),
      new THREE.Vector3(size, maxY, size)
    );
    geom.boundingSphere = new THREE.Sphere(
      new THREE.Vector3(size * 0.5, (minY + maxY) * 0.5, size * 0.5),
      Math.hypot(size * 0.71, (maxY - minY) * 0.5 + skirtDepth)
    );

    return geom;
  }

  createChunk(cx, cz, lodDiv) {
    const chunk = new Chunk(cx, cz, lodDiv);
    const geom = this.buildGeometry(cx, cz, lodDiv);
    const mesh = new THREE.Mesh(geom, this.material);
    mesh.position.set(cx * this.chunkSize, 0, cz * this.chunkSize);
    mesh.receiveShadow = true;
    // Terrain casting shadows onto itself is what gives valleys depth at a low
    // sun angle, so this stays on even though it costs.
    mesh.castShadow = true;
    mesh.matrixAutoUpdate = false;
    mesh.updateMatrix();
    mesh.name = `chunk_${chunk.key}`;
    chunk.mesh = mesh;
    this.group.add(mesh);
    return chunk;
  }

  releaseChunk(chunk) {
    this.group.remove(chunk.mesh);
    chunk.mesh.geometry.dispose();
    if (this.onChunkReleased) this.onChunkReleased(chunk);
  }

  /**
   * Stream chunks around a world position.
   * @param {THREE.Vector3} pos    camera/player position
   * @param {number} budget        max chunk builds this frame
   */
  update(pos, budget = 2) {
    this._frame++;
    const ccx = Math.floor(pos.x / this.chunkSize);
    const ccz = Math.floor(pos.z / this.chunkSize);
    const R = this.viewDistance;

    // Collect wanted chunks, nearest first so the player's immediate
    // surroundings resolve before the horizon.
    const wanted = [];
    for (let dz = -R; dz <= R; dz++) {
      for (let dx = -R; dx <= R; dx++) {
        const dist = Math.hypot(dx, dz);
        if (dist > R + 0.5) continue; // circular radius, not square
        wanted.push({ cx: ccx + dx, cz: ccz + dz, dist });
      }
    }
    wanted.sort((a, b) => a.dist - b.dist);

    const wantedKeys = new Set();
    let built = 0;

    for (const w of wanted) {
      const key = `${w.cx},${w.cz}`;
      wantedKeys.add(key);
      const lodDiv = this.lodFor(w.dist);
      const existing = this.chunks.get(key);

      if (!existing) {
        if (built < budget) {
          const chunk = this.createChunk(w.cx, w.cz, lodDiv);
          chunk.lastUsed = this._frame;
          this.chunks.set(key, chunk);
          if (this.onChunkBuilt) this.onChunkBuilt(chunk);
          built++;
        }
      } else {
        existing.lastUsed = this._frame;
        // Rebuild only when the LOD actually changes, and only within budget.
        if (existing.lodDiv !== lodDiv && built < budget) {
          const oldGeom = existing.mesh.geometry;
          existing.mesh.geometry = this.buildGeometry(w.cx, w.cz, lodDiv);
          oldGeom.dispose();
          existing.lodDiv = lodDiv;
          built++;
        }
      }
    }

    // Release chunks outside the radius.
    for (const [key, chunk] of this.chunks) {
      if (!wantedKeys.has(key)) {
        this.releaseChunk(chunk);
        this.chunks.delete(key);
      }
    }
  }

  /** True once the chunk containing `pos` exists — used to gate the loading screen. */
  isReady(pos) {
    return this.chunks.has(this.chunkKeyFor(pos.x, pos.z));
  }

  dispose() {
    for (const chunk of this.chunks.values()) {
      chunk.mesh.geometry.dispose();
      this.group.remove(chunk.mesh);
    }
    this.chunks.clear();
    this.material.dispose();
    this.scene.remove(this.group);
  }
}
