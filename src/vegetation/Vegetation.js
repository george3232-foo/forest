import * as THREE from 'three';
import { Simplex } from '../core/Noise.js';
import { buildTreeLibrary, buildFallenLog, buildStump } from './TreeFactory.js';
import {
  footprintRadius,
  buildRock,
  buildBoulder,
  buildMushroom,
  buildFern,
  buildGrassTuft,
  buildStick,
  buildFlower,
  buildRootArch,
  createPropMaterials,
} from './PropFactory.js';
import { scatterChunk, createScatterRules } from '../world/Scatter.js';

/**
 * Vegetation and prop instancing.
 *
 * The critical design constraint: one InstancedMesh per (object type, variant)
 * for the WHOLE world, not per chunk.
 *
 * The obvious implementation — build a fresh InstancedMesh for each chunk as it
 * streams in — produces thousands of draw calls holding a couple of dozen
 * instances each, which defeats the entire point of instancing. Instancing wins
 * by amortising one draw call over many instances; splitting by chunk amortises
 * it over almost nothing.
 *
 * So each pool owns one large matrix buffer. A chunk allocates a contiguous
 * slot range, writes its transforms, and marks only that range dirty. When a
 * chunk is released its range is freed and backfilled from the tail, which
 * keeps the live instances densely packed at the front of the buffer so
 * `mesh.count` can stay tight.
 *
 * Trees keep three LOD levels, each its own pool. A chunk writes its trees into
 * exactly one LOD pool at a time and migrates between them as the player moves.
 */

const TREE_LOD_DISTANCES = [70, 170];
const CHUNK_SIZE = 96;

/**
 * Cell size for the collider spatial hash, in metres.
 *
 * Sized a little above the typical query radius (player radius + ~4m) so a
 * lookup usually touches a 2x2 block of cells. Smaller cells mean more buckets
 * to visit per query; larger ones mean more colliders tested per bucket.
 */
const COLLIDER_CELL = 6;

/**
 * Multiplier for packing a signed 2D cell coordinate into one integer key.
 * Large enough that no realistic world extent causes cx and cz to collide.
 */
const COLLIDER_HASH_STRIDE = 73856093;

/**
 * A single InstancedMesh plus a free-list allocator over its instance slots.
 *
 * Slots are allocated as contiguous blocks. Freeing a block moves instances
 * from the end of the live region into the hole, so the live region is always
 * [0, liveCount) with no gaps. The owning chunk records where its instances
 * ended up so a later free can find them.
 */
class InstancePool {
  constructor(geometry, material, capacity, opts = {}) {
    this.capacity = capacity;
    this.liveCount = 0;

    this.mesh = new THREE.InstancedMesh(geometry, material, capacity);
    this.mesh.count = 0;
    this.mesh.frustumCulled = false; // pool spans the whole streamed area
    this.mesh.matrixAutoUpdate = false;
    this.mesh.castShadow = opts.castShadow ?? false;
    this.mesh.receiveShadow = opts.receiveShadow ?? false;
    if (opts.customDepthMaterial) this.mesh.customDepthMaterial = opts.customDepthMaterial;
    this.mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);

    /** Which owner (chunk key) holds each live slot, for backfill bookkeeping. */
    this.slotOwner = new Array(capacity).fill(null);
    /** owner -> array of slot indices it currently occupies. */
    this.owners = new Map();

    this._m = new THREE.Matrix4();
    this._dirtyLo = Infinity;
    this._dirtyHi = -1;
  }

  markDirty(lo, hi) {
    if (lo < this._dirtyLo) this._dirtyLo = lo;
    if (hi > this._dirtyHi) this._dirtyHi = hi;
  }

  /**
   * Write `matrices.length` transforms for `owner`.
   * Returns false if the pool is full — callers treat that as "skip these",
   * which degrades density rather than throwing during streaming.
   */
  allocate(owner, matrices) {
    if (this.owners.has(owner)) this.free(owner);
    const n = matrices.length;
    if (n === 0) return true;
    if (this.liveCount + n > this.capacity) return false;

    const slots = new Array(n);
    for (let i = 0; i < n; i++) {
      const slot = this.liveCount + i;
      this.mesh.setMatrixAt(slot, matrices[i]);
      this.slotOwner[slot] = owner;
      slots[i] = slot;
    }
    this.markDirty(this.liveCount, this.liveCount + n - 1);
    this.liveCount += n;
    this.mesh.count = this.liveCount;
    this.owners.set(owner, slots);
    return true;
  }

  /**
   * Release an owner's slots, backfilling each hole with an instance taken from
   * the end of the live region so the buffer stays compact.
   */
  free(owner) {
    const slots = this.owners.get(owner);
    if (!slots) return;
    this.owners.delete(owner);

    // Descending so that when a hole is at the tail we simply shrink.
    slots.sort((a, b) => b - a);

    for (const slot of slots) {
      const last = this.liveCount - 1;
      if (slot !== last) {
        // Move the final live instance into the hole.
        this.mesh.getMatrixAt(last, this._m);
        this.mesh.setMatrixAt(slot, this._m);
        const movedOwner = this.slotOwner[last];
        this.slotOwner[slot] = movedOwner;
        // Repoint that owner's record at the new slot.
        const movedSlots = this.owners.get(movedOwner);
        if (movedSlots) {
          const idx = movedSlots.indexOf(last);
          if (idx !== -1) movedSlots[idx] = slot;
        }
        this.markDirty(slot, slot);
      }
      this.slotOwner[last] = null;
      this.liveCount--;
    }
    this.mesh.count = this.liveCount;
  }

  /** Upload only the touched range; a full re-upload per chunk is wasteful. */
  flush() {
    if (this._dirtyHi < this._dirtyLo) return;
    const attr = this.mesh.instanceMatrix;
    // three.js exposes a single update range; clamp it to the dirty window.
    attr.clearUpdateRanges?.();
    if (attr.addUpdateRange) {
      attr.addUpdateRange(this._dirtyLo * 16, (this._dirtyHi - this._dirtyLo + 1) * 16);
    } else {
      attr.updateRange.offset = this._dirtyLo * 16;
      attr.updateRange.count = (this._dirtyHi - this._dirtyLo + 1) * 16;
    }
    attr.needsUpdate = true;
    this._dirtyLo = Infinity;
    this._dirtyHi = -1;
  }

  dispose() {
    this.mesh.dispose();
  }
}

export class Vegetation {
  constructor(scene, sampler, quality) {
    this.scene = scene;
    this.sampler = sampler;
    this.quality = quality;

    this.group = new THREE.Group();
    this.group.name = 'Vegetation';
    scene.add(this.group);

    this.clusterNoise = new Simplex(sampler.seed + 404);
    this.rules = createScatterRules();
    this.materials = createPropMaterials();
    this.treeLibrary = buildTreeLibrary(4, 3);

    this.propGeoms = {
      rock: [0, 1, 2, 3].map((i) => buildRock(100 + i * 37, 1, 0.45)),
      // Base size 1.0, not 2.2. The scatter rule applies its own jitterScale on
      // top (up to 2.2x), and baking a large size in here multiplied with that
      // to produce 15m boulders — larger than the trees they sit under.
      boulder: [0, 1, 2].map((i) => buildBoulder(200 + i * 53, 1.0)),
      mushroom: [0, 1, 2].map((i) => buildMushroom(300 + i * 29)),
      fern: [0, 1, 2, 3].map((i) => buildFern(400 + i * 41)),
      grassTuft: [0, 1, 2].map((i) => buildGrassTuft(500 + i * 17)),
      stick: [0, 1, 2].map((i) => buildStick(600 + i * 23)),
      flower: [0, 1, 2].map((i) => buildFlower(700 + i * 31)),
      rootArch: [0, 1, 2].map((i) => buildRootArch(800 + i * 19)),
      fallenLog: [0, 1].map((i) => buildFallenLog(900 + i * 43)),
      stump: [0, 1].map((i) => buildStump(1000 + i * 47)),
    };

    /**
     * Measured horizontal extents per geometry variant, in local units.
     *
     * Collision shapes are derived from these rather than declared by hand, so
     * a geometry change automatically updates its collision. Each entry records
     * both the bounding radius and the oriented XZ extents, because elongated
     * props (fallen logs) need a capsule rather than a single circle — a circle
     * covering a 10m log would block a 10m-wide corridor of empty forest.
     */
    this.propFootprints = {};
    for (const [name, geoms] of Object.entries(this.propGeoms)) {
      this.propFootprints[name] = geoms.map((g) => {
        const radius = footprintRadius(g);
        g.computeBoundingBox();
        const bb = g.boundingBox;
        return {
          radius,
          halfX: (bb.max.x - bb.min.x) * 0.5,
          halfZ: (bb.max.z - bb.min.z) * 0.5,
          centreX: (bb.max.x + bb.min.x) * 0.5,
          centreZ: (bb.max.z + bb.min.z) * 0.5,
        };
      });
    }

    // Capacities are sized for the worst realistic case at the widest view
    // distance. Overshooting costs GPU memory; undershooting silently drops
    // objects, so these lean generous.
    //
    // `maxDist` culls a prop type beyond a radius, in metres. Ground clutter
    // covers under a pixel at range, so populating it out to the full view
    // distance spends millions of triangles on nothing. Large silhouette props
    // (boulders, logs) have no limit — those you do read at distance.
    /**
     * `solidity` replaces the old hand-written `collide` radii.
     *
     * It is a fraction of the geometry's *measured* footprint radius (see
     * footprintRadius) rather than an absolute metre value, so collision can
     * never drift out of sync with the mesh again. Values below 1.0 account for
     * the difference between a prop's outermost vertex and the part of it that
     * is genuinely impassable: a boulder is close to solid all the way out, a
     * stump's root spurs splay wider than its trunk and are walked over.
     *
     * Omitting `solidity` means "no collision" — correct for anything the
     * player should brush straight through, like ferns and sticks.
     */
    this.propSpecs = [
      { rule: 'rock', geoms: 'rock', mat: 'rockMat', cap: 6000, shadow: true, maxDist: 150, solidity: 0.8 },
      { rule: 'boulder', geoms: 'boulder', mat: 'rockMat', cap: 1800, shadow: true, solidity: 0.9 },
      { rule: 'fallenLog', geoms: 'fallenLog', mat: 'mossyWoodMat', cap: 900, shadow: true, solidity: 0.85 },
      { rule: 'stump', geoms: 'stump', mat: 'mossyWoodMat', cap: 700, shadow: true, solidity: 0.55 },
      { rule: 'rootArch', geoms: 'rootArch', mat: 'woodMat', cap: 2500, shadow: false, maxDist: 110 },
      { rule: 'fern', geoms: 'fern', mat: 'fernMat', cap: 14000, shadow: false, maxDist: 115 },
      { rule: 'grassTuft', geoms: 'grassTuft', mat: 'grassTuftMat', cap: 12000, shadow: false, maxDist: 95 },
      { rule: 'mushroom', geoms: 'mushroom', mat: 'mushroomMat', cap: 6000, shadow: false, maxDist: 65 },
      { rule: 'flower', geoms: 'flower', mat: 'flowerMat', cap: 8000, shadow: false, maxDist: 75 },
      { rule: 'stick', geoms: 'stick', mat: 'woodMat', cap: 8000, shadow: false, maxDist: 80 },
    ];

    this.buildPools();

    /** chunkKey -> { treeLod: Map<species, lodIndex>, propLoaded: Set<string> } */
    this.chunkData = new Map();
    /** chunkKey -> cached tree placements, so LOD swaps do not re-scatter. */
    this.treePlacements = new Map();
    /** chunkKey -> cached prop placements, so distance swaps do not re-scatter. */
    this.propPlacements = new Map();
    this.colliders = new Map();

    /**
     * Spatial hash over all live colliders: packed cell key -> collider array.
     * Keeps broadphase cost proportional to local density rather than to the
     * total collider count in the 3x3 chunk neighbourhood.
     */
    this._colliderGrid = new Map();
    /** Largest live collider radius, used to pad query bounds. */
    this._maxColliderRadius = 0;
    /** Reused result buffer — getNearbyColliders runs on every physics substep. */
    this._colliderQueryResult = [];

    this._m4 = new THREE.Matrix4();
    this._q = new THREE.Quaternion();
    this._yawQ = new THREE.Quaternion();
    this._up = new THREE.Vector3(0, 1, 0);
    this._nrmV = new THREE.Vector3();
    this._pos = new THREE.Vector3();
    this._scl = new THREE.Vector3();
    this._nrm = { x: 0, y: 1, z: 0 };
  }

  buildPools() {
    const q = this.quality;
    /** key -> InstancePool */
    this.pools = new Map();

    // --- tree pools: one per (species, variant, lod) ---------------------
    for (const [speciesName, lib] of this.treeLibrary) {
      // Trees thin out fast with distance thanks to LOD, but the far LOD holds
      // the most chunks, so give it the largest share.
      const caps = [900, 1800, 4200];
      for (let v = 0; v < lib.variants.length; v++) {
        for (let lod = 0; lod < lib.variants[v].lods.length; lod++) {
          const geo = lib.variants[v].lods[lod];
          const cap = Math.ceil(caps[lod] / lib.variants.length);

          this.pools.set(`tree:${speciesName}:${v}:${lod}:trunk`, new InstancePool(
            geo.trunk, lib.barkMaterial, cap,
            { castShadow: q.shadows, receiveShadow: q.shadows, customDepthMaterial: lib.barkDepth }
          ));
          this.pools.set(`tree:${speciesName}:${v}:${lod}:canopy`, new InstancePool(
            geo.canopy, lib.leafMaterial, cap,
            { castShadow: q.shadows, receiveShadow: q.shadows, customDepthMaterial: lib.leafDepth }
          ));
        }
      }
    }

    // --- prop pools: one per (type, variant) ------------------------------
    for (const spec of this.propSpecs) {
      const geoms = this.propGeoms[spec.geoms];
      const cap = Math.ceil(spec.cap / geoms.length);
      for (let g = 0; g < geoms.length; g++) {
        this.pools.set(`prop:${spec.rule}:${g}`, new InstancePool(
          geoms[g], this.materials[spec.mat], cap,
          { castShadow: spec.shadow && q.shadows, receiveShadow: q.shadows }
        ));
      }
    }

    for (const pool of this.pools.values()) this.group.add(pool.mesh);
  }

  composeMatrix(p, tiltAmount, out) {
    this._pos.set(p.x, p.y, p.z);
    this._scl.set(p.scale, p.scale, p.scale);

    if (tiltAmount > 0) {
      this.sampler.normal(p.x, p.z, 0.8, this._nrm);
      this._nrmV.set(this._nrm.x, this._nrm.y, this._nrm.z);
      this._nrmV.lerp(this._up, 1 - tiltAmount).normalize();
      this._q.setFromUnitVectors(this._up, this._nrmV);
      this._yawQ.setFromAxisAngle(this._up, p.rotation);
      this._q.multiply(this._yawQ);
    } else {
      this._q.setFromAxisAngle(this._up, p.rotation);
    }

    return out.compose(this._pos, this._q, this._scl);
  }

  /** Write one chunk's trees into the pools for the given LOD. */
  writeTrees(chunkKey, speciesName, placements, lod) {
    const lib = this.treeLibrary.get(speciesName);
    const variantCount = lib.variants.length;

    // Group by variant so each pool gets one contiguous allocation.
    const byVariant = Array.from({ length: variantCount }, () => []);
    for (const p of placements) byVariant[p.variant % variantCount].push(p);

    for (let v = 0; v < variantCount; v++) {
      const list = byVariant[v];
      const matrices = list.map((p) => this.composeMatrix(p, 0, new THREE.Matrix4()));
      this.pools.get(`tree:${speciesName}:${v}:${lod}:trunk`)?.allocate(chunkKey, matrices);
      this.pools.get(`tree:${speciesName}:${v}:${lod}:canopy`)?.allocate(chunkKey, matrices);
    }
  }

  /** Remove a chunk's trees from every LOD pool of one species. */
  clearTrees(chunkKey, speciesName) {
    const lib = this.treeLibrary.get(speciesName);
    for (let v = 0; v < lib.variants.length; v++) {
      for (let lod = 0; lod < 3; lod++) {
        this.pools.get(`tree:${speciesName}:${v}:${lod}:trunk`)?.free(chunkKey);
        this.pools.get(`tree:${speciesName}:${v}:${lod}:canopy`)?.free(chunkKey);
      }
    }
  }

  populateChunk(chunk) {
    const key = chunk.key;
    if (this.chunkData.has(key)) return;

    const chunkInfo = { cx: chunk.cx, cz: chunk.cz, size: CHUNK_SIZE };
    const q = this.quality;
    const colliders = [];
    const treeLod = new Map();
    const placementsBySpecies = new Map();

    // Which LOD this chunk starts at, from its distance to the camera.
    const startLod = this._lodForChunk(chunk.cx, chunk.cz, this._lastCamera);

    for (const speciesName of ['pine', 'oak', 'birch', 'ancient']) {
      const placements = scatterChunk(
        this.rules[speciesName],
        chunkInfo,
        this.sampler,
        this.clusterNoise,
        q.treeDensity
      );
      if (placements.length === 0) continue;

      placementsBySpecies.set(speciesName, placements);
      this.writeTrees(key, speciesName, placements, startLod);
      treeLod.set(speciesName, startLod);

      const lib = this.treeLibrary.get(speciesName);
      for (const p of placements) {
        const variant = lib.variants[p.variant % lib.variants.length];
        colliders.push({ x: p.x, z: p.z, radius: variant.radius * p.scale * 1.15 });
      }
    }

    // --- props ------------------------------------------------------------
    const propPlacements = new Map();
    const chunkDist = this._chunkDistance(chunk.cx, chunk.cz, this._lastCamera);

    for (const spec of this.propSpecs) {
      const rule = this.rules[spec.rule];
      const placements = scatterChunk(
        rule,
        chunkInfo,
        this.sampler,
        this.clusterNoise,
        q.detailDensity
      );
      if (placements.length === 0) continue;

      // Cache regardless of distance so a later approach can populate without
      // re-running the (comparatively expensive) Poisson scatter.
      propPlacements.set(spec.rule, placements);

      if (spec.solidity) {
        const fp = this.propFootprints[spec.geoms];
        const geomCount = this.propGeoms[spec.geoms].length;
        for (const p of placements) {
          const gi = p.variant % geomCount;
          this._emitColliders(colliders, p, fp[gi], spec.solidity);
        }
      }

      if (spec.maxDist && chunkDist > spec.maxDist) continue;
      this._writeProp(key, spec, placements);
    }

    this.chunkData.set(key, { treeLod, propLoaded: new Set() });
    // Record which prop types actually got written, so update() knows what to
    // add or remove as the player moves.
    const loaded = this.chunkData.get(key).propLoaded;
    for (const spec of this.propSpecs) {
      if (!propPlacements.has(spec.rule)) continue;
      if (!spec.maxDist || chunkDist <= spec.maxDist) loaded.add(spec.rule);
    }

    this.treePlacements.set(key, placementsBySpecies);
    this.propPlacements.set(key, propPlacements);
    this.colliders.set(key, colliders);
    this._indexColliders(key, colliders);
  }

  /**
   * Emit collision cylinders for one placed prop.
   *
   * Round props get a single cylinder. Elongated ones (a fallen log is ~20x
   * longer than it is thick) get a chain of overlapping cylinders laid along
   * their long axis — a capsule approximation. Using one big circle for a log
   * would wall off a corridor of empty forest many metres wide, which reads as
   * an invisible barrier and is far more disorienting than no collision at all.
   */
  _emitColliders(out, p, fp, solidity) {
    const scale = p.scale;
    const cos = Math.cos(p.rotation);
    const sin = Math.sin(p.rotation);

    // The geometry's XZ centre may be offset from its origin (buildFallenLog
    // runs from x=0 outward), so rotate that offset into world space rather
    // than assuming the mesh is centred on its placement point.
    const offX = fp.centreX * scale;
    const offZ = fp.centreZ * scale;
    const baseX = p.x + offX * cos - offZ * sin;
    const baseZ = p.z + offX * sin + offZ * cos;

    // Aspect ratio of the local XZ footprint decides round vs elongated.
    const long = Math.max(fp.halfX, fp.halfZ);
    const short = Math.min(fp.halfX, fp.halfZ);
    const aspect = short > 1e-4 ? long / short : 1;

    if (aspect < 2.0) {
      out.push({ x: baseX, z: baseZ, radius: fp.radius * scale * solidity });
      return;
    }

    // Capsule: thickness comes from the short axis, spacing from the long one.
    const thickness = short * scale * solidity;
    const halfLen = long * scale * solidity;
    // Enough spheres that consecutive ones overlap rather than leaving gaps.
    const steps = Math.max(2, Math.ceil(halfLen / Math.max(thickness, 0.15)));

    // The prop's yaw, plus which local axis is the long one.
    const alongX = fp.halfX >= fp.halfZ;
    const yaw = p.rotation + (alongX ? 0 : Math.PI * 0.5);
    const dirX = Math.cos(yaw);
    const dirZ = Math.sin(yaw);

    for (let i = 0; i < steps; i++) {
      // Spread from -halfLen to +halfLen inclusive.
      const t = steps === 1 ? 0 : (i / (steps - 1)) * 2 - 1;
      const d = t * (halfLen - thickness);
      out.push({
        x: baseX + dirX * d,
        z: baseZ + dirZ * d,
        radius: thickness,
      });
    }
  }

  /** Write one prop type's placements for a chunk into its pools. */
  _writeProp(chunkKey, spec, placements) {
    const rule = this.rules[spec.rule];
    const geomCount = this.propGeoms[spec.geoms].length;
    const byGeom = Array.from({ length: geomCount }, () => []);
    for (const p of placements) byGeom[p.variant % geomCount].push(p);

    for (let g = 0; g < geomCount; g++) {
      const list = byGeom[g];
      if (list.length === 0) continue;
      const matrices = list.map((p) =>
        this.composeMatrix(p, rule.alignToSlope, new THREE.Matrix4())
      );
      this.pools.get(`prop:${spec.rule}:${g}`)?.allocate(chunkKey, matrices);
    }
  }

  /** Remove one prop type's instances for a chunk. */
  _clearProp(chunkKey, spec) {
    const geomCount = this.propGeoms[spec.geoms].length;
    for (let g = 0; g < geomCount; g++) {
      this.pools.get(`prop:${spec.rule}:${g}`)?.free(chunkKey);
    }
  }

  _chunkDistance(cx, cz, cameraPos) {
    if (!cameraPos) return 0;
    const centerX = (cx + 0.5) * CHUNK_SIZE;
    const centerZ = (cz + 0.5) * CHUNK_SIZE;
    return Math.hypot(cameraPos.x - centerX, cameraPos.z - centerZ);
  }

  /**
   * Re-apply quality settings to the already-built instance pools.
   *
   * Pools are created once at startup with the shadow flags of whatever tier
   * was active then, and they outlive tier changes. Without this the flags go
   * stale — harmless while shadows are globally disabled, but the moment the
   * adaptive manager promotes back to a shadowed tier, every pool built during
   * a low-tier spell is silently excluded from the shadow map.
   */
  applyQuality(quality) {
    this.quality = quality;
    const shadows = quality.shadows;

    for (const [key, pool] of this.pools) {
      const isTree = key.startsWith('tree:');
      let casts = shadows;
      if (!isTree) {
        const ruleName = key.split(':')[1];
        const spec = this.propSpecs.find((s) => s.rule === ruleName);
        casts = shadows && !!spec?.shadow;
      }
      pool.mesh.castShadow = casts;
      pool.mesh.receiveShadow = shadows;
    }
  }

  releaseChunk(chunk) {
    const key = chunk.key;
    if (!this.chunkData.has(key)) return;

    for (const speciesName of ['pine', 'oak', 'birch', 'ancient']) {
      this.clearTrees(key, speciesName);
    }
    for (const spec of this.propSpecs) {
      const geomCount = this.propGeoms[spec.geoms].length;
      for (let g = 0; g < geomCount; g++) {
        this.pools.get(`prop:${spec.rule}:${g}`)?.free(key);
      }
    }

    this.chunkData.delete(key);
    this.treePlacements.delete(key);
    this.propPlacements.delete(key);
    const releasedColliders = this.colliders.get(key);
    if (releasedColliders) this._deindexColliders(releasedColliders);
    this.colliders.delete(key);
  }

  _lodForChunk(cx, cz, cameraPos) {
    if (!cameraPos) return 0;
    const centerX = (cx + 0.5) * CHUNK_SIZE;
    const centerZ = (cz + 0.5) * CHUNK_SIZE;
    const dist = Math.hypot(cameraPos.x - centerX, cameraPos.z - centerZ);
    if (dist < TREE_LOD_DISTANCES[0]) return 0;
    if (dist < TREE_LOD_DISTANCES[1]) return 1;
    return 2;
  }

  /**
   * Migrate chunks between tree LOD pools and stream small props in and out by
   * distance, then upload any touched instance ranges.
   *
   * At most one chunk does structural work per frame: rewriting every transform
   * in a chunk is exactly the kind of spike that LOD exists to prevent, so
   * spreading migrations across frames matters more than converging instantly.
   * Hysteresis on the prop threshold stops a chunk sitting on the boundary from
   * loading and unloading every frame.
   */
  update(cameraPos) {
    this._lastCamera = cameraPos;
    let worked = false;

    for (const [key, data] of this.chunkData) {
      if (worked) break;
      const [cx, cz] = key.split(',').map(Number);
      const dist = this._chunkDistance(cx, cz, cameraPos);

      // --- tree LOD migration ---------------------------------------------
      const wantLod = this._lodForChunk(cx, cz, cameraPos);
      const treeList = this.treePlacements.get(key);
      if (treeList) {
        for (const [speciesName, currentLod] of data.treeLod) {
          if (currentLod === wantLod) continue;
          const list = treeList.get(speciesName);
          if (!list) continue;
          this.clearTrees(key, speciesName);
          this.writeTrees(key, speciesName, list, wantLod);
          data.treeLod.set(speciesName, wantLod);
          worked = true;
          break;
        }
      }
      if (worked) break;

      // --- prop distance streaming -----------------------------------------
      const props = this.propPlacements.get(key);
      if (!props) continue;
      for (const spec of this.propSpecs) {
        if (!spec.maxDist) continue;
        const placements = props.get(spec.rule);
        if (!placements) continue;
        const loaded = data.propLoaded.has(spec.rule);
        // 12m of hysteresis: load inside maxDist, unload only past maxDist+12.
        if (!loaded && dist <= spec.maxDist) {
          this._writeProp(key, spec, placements);
          data.propLoaded.add(spec.rule);
          worked = true;
          break;
        }
        if (loaded && dist > spec.maxDist + 12) {
          this._clearProp(key, spec);
          data.propLoaded.delete(spec.rule);
          worked = true;
          break;
        }
      }
    }

    for (const pool of this.pools.values()) pool.flush();
  }

  /**
   * Colliders overlapping a circle at (x, z).
   *
   * Served from a uniform spatial hash rather than by scanning chunk lists. The
   * previous implementation walked every collider in the 3x3 chunk
   * neighbourhood — around 2000 entries once capsule chains were added — on
   * every call, and the controller calls this on every physics substep (up to 8
   * per frame at 120Hz fixed step). Measured at 46us per query, which is
   * tolerable at current density and gets steadily worse as clutter grows.
   *
   * The hash buckets at COLLIDER_CELL metres, so a query touches only the few
   * cells its radius spans. Results are written into a reused array: this is a
   * hot path and returning a fresh array per call produced avoidable garbage.
   */
  getNearbyColliders(x, z, radius = 4) {
    const out = this._colliderQueryResult;
    out.length = 0;

    const inv = 1 / COLLIDER_CELL;
    // Cells are padded by the largest collider radius present, since a big
    // boulder centred in a neighbouring cell can still overlap this query.
    const reach = radius + this._maxColliderRadius;
    const minX = Math.floor((x - reach) * inv);
    const maxX = Math.floor((x + reach) * inv);
    const minZ = Math.floor((z - reach) * inv);
    const maxZ = Math.floor((z + reach) * inv);

    for (let cz = minZ; cz <= maxZ; cz++) {
      for (let cx = minX; cx <= maxX; cx++) {
        const bucket = this._colliderGrid.get(cx * COLLIDER_HASH_STRIDE + cz);
        if (bucket === undefined) continue;
        for (let i = 0; i < bucket.length; i++) {
          const c = bucket[i];
          const dx = c.x - x;
          const dz = c.z - z;
          const reachC = radius + c.radius;
          if (dx * dx + dz * dz < reachC * reachC) out.push(c);
        }
      }
    }
    return out;
  }

  /** Insert one chunk's colliders into the spatial hash. */
  _indexColliders(key, list) {
    const inv = 1 / COLLIDER_CELL;
    for (const c of list) {
      if (c.radius > this._maxColliderRadius) this._maxColliderRadius = c.radius;
      // Register in every cell the collider's own extent touches, so a query
      // that only looks at its own cell still finds overlapping neighbours.
      const minX = Math.floor((c.x - c.radius) * inv);
      const maxX = Math.floor((c.x + c.radius) * inv);
      const minZ = Math.floor((c.z - c.radius) * inv);
      const maxZ = Math.floor((c.z + c.radius) * inv);
      for (let cz = minZ; cz <= maxZ; cz++) {
        for (let cx = minX; cx <= maxX; cx++) {
          const hash = cx * COLLIDER_HASH_STRIDE + cz;
          let bucket = this._colliderGrid.get(hash);
          if (bucket === undefined) {
            bucket = [];
            this._colliderGrid.set(hash, bucket);
          }
          bucket.push(c);
        }
      }
    }
  }

  /** Remove one chunk's colliders from the spatial hash. */
  _deindexColliders(list) {
    const inv = 1 / COLLIDER_CELL;
    for (const c of list) {
      const minX = Math.floor((c.x - c.radius) * inv);
      const maxX = Math.floor((c.x + c.radius) * inv);
      const minZ = Math.floor((c.z - c.radius) * inv);
      const maxZ = Math.floor((c.z + c.radius) * inv);
      for (let cz = minZ; cz <= maxZ; cz++) {
        for (let cx = minX; cx <= maxX; cx++) {
          const hash = cx * COLLIDER_HASH_STRIDE + cz;
          const bucket = this._colliderGrid.get(hash);
          if (bucket === undefined) continue;
          const idx = bucket.indexOf(c);
          if (idx !== -1) {
            // Swap-pop: order within a bucket is irrelevant.
            bucket[idx] = bucket[bucket.length - 1];
            bucket.pop();
          }
          if (bucket.length === 0) this._colliderGrid.delete(hash);
        }
      }
    }
  }

  dispose() {
    for (const pool of this.pools.values()) pool.dispose();
    this.pools.clear();
    for (const list of Object.values(this.propGeoms)) {
      for (const g of list) g.dispose();
    }
    for (const lib of this.treeLibrary.values()) {
      for (const v of lib.variants) {
        for (const lod of v.lods) {
          lod.trunk.dispose();
          lod.canopy.dispose();
        }
      }
      lib.barkMaterial.dispose();
      lib.leafMaterial.dispose();
    }
    for (const m of Object.values(this.materials)) m.dispose();
    this.scene.remove(this.group);
  }
}
