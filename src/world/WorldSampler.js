import { Simplex, fbm, ridged, warpedFbm, clamp, smoothstep, norm01, lerp } from '../core/Noise.js';

/**
 * WorldSampler is the authority on "what is at (x, z)".
 *
 * Terrain meshing, player collision, and every scatter decision call into this
 * one object. Keeping it single-source avoids the classic bug where trees float
 * because the collision heightfield and the render mesh disagree by an epsilon.
 *
 * All functions are pure and stateless apart from the noise tables, so this can
 * be moved into a worker later without changes.
 */
export class WorldSampler {
  constructor(seed = 20260804) {
    this.seed = seed;
    // Separate noise instances so tweaking one channel does not shift another.
    this.nBase = new Simplex(seed + 1);
    this.nHills = new Simplex(seed + 2);
    this.nRidge = new Simplex(seed + 3);
    this.nDetail = new Simplex(seed + 4);
    this.nMoisture = new Simplex(seed + 5);
    this.nTemp = new Simplex(seed + 6);
    this.nRiver = new Simplex(seed + 7);
    this.nClearing = new Simplex(seed + 8);
    this.nRock = new Simplex(seed + 9);

    // Vertical scales, in metres.
    this.baseAmp = 26.0;
    this.hillAmp = 11.0;
    this.ridgeAmp = 34.0;
    this.detailAmp = 1.6;

    /**
     * Mean ground elevation, in metres above the water plane.
     *
     * The noise sum in `height()` is symmetric about zero, so some positive
     * offset is needed or half the landmass falls below waterLevel and the world
     * renders as an endless lake.
     *
     * But it must stay *small*. The water surface is a single flat plane at
     * waterLevel, so every river is pinned to that height, which means all the
     * relief between mean ground and the water has to be crossed on the
     * riverbank. At 22m that bank became an unclimbable 60-degree wall and the
     * player could not reach the water at all.
     *
     * So this handles only the gentle average lift; the soft floor below does
     * the actual work of keeping troughs dry. Splitting the two responsibilities
     * is what allows banks to stay gentle without drowning the world.
     */
    this.landBase = 9.0;

    // Water plane elevation. River beds are carved to sit below this.
    this.waterLevel = 0.0;

    /**
     * Terrain is smoothly compressed toward this height instead of being allowed
     * to sink below the water plane. See the soft floor in `height()`.
     */
    this.groundFloor = 1.0;

    /**
     * Height above the water plane at which a fall reads as fully impressive.
     * Used to normalise the waterfall site score, so the scan keeps ranking
     * sites sensibly when the terrain amplitudes change.
     */
    this.goodFallHeight = 18.0;

    // Cached waterfall site, resolved lazily on first request.
    this._waterfall = null;
  }

  /**
   * River field: distance-like value where 0 is the channel centre and 1 is far
   * from any water. Built from a warped ridge so the river meanders instead of
   * running in a straight line.
   *
   * The multiplier sets how quickly the field saturates, and therefore how much
   * horizontal room the valley carve has to work with. Every threshold in the
   * project that reads `river` — scatter rules, grass suitability, terrain
   * wetness, moisture — is calibrated against this scaling, so changing it
   * shifts all of them at once.
   */
  riverField(x, z) {
    const s = 0.0016;
    // Two warp octaves give the channel believable snaking.
    const wx = fbm(this.nRiver, x * s * 0.5 + 11.7, z * s * 0.5 - 3.1, 3) * 260;
    const wz = fbm(this.nRiver, x * s * 0.5 - 7.3, z * s * 0.5 + 9.4, 3) * 260;
    const v = this.nRiver.noise2D((x + wx) * s, (z + wz) * s);
    // |v| near zero means we are on the zero-crossing: the river centreline.
    return clamp(Math.abs(v) * 3.1, 0, 1);
  }

  /**
   * Clearing field: 1 in open meadow, 0 in dense wood. Drives both a slight
   * terrain flattening and a large drop in tree density.
   */
  clearingField(x, z) {
    const n = norm01(warpedFbm(this.nClearing, x * 0.0009, z * 0.0009, 3, 0.9));
    return smoothstep(0.62, 0.78, n);
  }

  /** Rockiness, used for cliff strength and stone scatter weighting. */
  rockField(x, z) {
    return norm01(fbm(this.nRock, x * 0.0013, z * 0.0013, 3));
  }

  /**
   * Terrain elevation in metres. This is the hot path — it is called for every
   * chunk vertex and every scatter candidate, so it avoids allocations and
   * keeps octave counts modest.
   */
  height(x, z) {
    // Mean ground level. Without this the zero-centred noise below puts half the
    // world under the water plane — see the landBase comment in the constructor.
    let h = this.landBase;

    // Large rolling landform, domain-warped so it never reads as smooth blobs.
    h += warpedFbm(this.nBase, x * 0.0012, z * 0.0012, 5, 0.8) * this.baseAmp;

    // Medium hills.
    h += fbm(this.nHills, x * 0.0045, z * 0.0045, 4) * this.hillAmp;

    // Ridged component gated by the rock field, so cliffs appear in bands
    // rather than uniformly across the whole map.
    const rock = this.rockField(x, z);
    const cliffMask = smoothstep(0.52, 0.8, rock);
    if (cliffMask > 0.001) {
      const r = ridged(this.nRidge, x * 0.0031, z * 0.0031, 4);
      // Squaring sharpens the crest and keeps the base from lifting.
      h += r * r * this.ridgeAmp * cliffMask;
    }

    // Fine surface detail, keeps close-up ground from looking like glass.
    h += fbm(this.nDetail, x * 0.035, z * 0.035, 3) * this.detailAmp;

    // Flatten clearings so meadows feel walkable and readable. Operates on the
    // deviation from landBase, not on absolute height — scaling the absolute
    // value would drag every clearing toward the water plane.
    const clear = this.clearingField(x, z);
    if (clear > 0.001) {
      const rel = h - this.landBase;
      h = this.landBase + lerp(rel, rel * 0.72 + 2.0, clear * 0.5);
    }

    // --- soft floor -------------------------------------------------------
    //
    // Prevents the zero-centred noise from sinking large areas below the water
    // plane, without the blanket elevation offset that made riverbanks
    // unclimbable.
    //
    // A hard `max(h, floor)` would clamp every trough to exactly the same
    // height, producing conspicuous dead-flat plateaus wherever the noise dips.
    // This instead compresses the approach to the floor asymptotically: terrain
    // well above it is untouched, terrain near it is squashed but keeps its
    // relative variation, and nothing ever quite reaches it.
    const floor = this.groundFloor;
    if (h < floor + 14.0) {
      const over = h - floor;
      // Softplus-style knee. Smooth in the first derivative, so shading and
      // slope-aware placement see no discontinuity at the transition.
      const k = 6.0;
      h = floor + k * Math.log1p(Math.exp(over / k));
    }

    // --- river valley -----------------------------------------------------
    //
    // Cut in two stages. Stage 1 lowers a broad valley toward the water plane,
    // which is the gentle landform a river actually occupies. Stage 2 cuts the
    // narrow wetted channel within that valley floor. Both run after the soft
    // floor so the channel is free to sit below it.
    const rf = this.riverField(x, z);
    if (rf < 1.0) {
      // Wide and smooth, so the approach to any river is a walkable slope.
      const valley = 1.0 - smoothstep(0.0, 0.9, rf);
      if (valley > 0.001) {
        const floorY = this.waterLevel + 1.2;
        // Cubic falloff keeps the valley rim soft while still reaching the floor
        // near the centre.
        h = lerp(h, Math.min(h, floorY), valley * valley * valley * 0.95);
      }

      // Wetted channel: a wadeable bed, not a trench.
      const bank = 1.0 - smoothstep(0.0, 0.3, rf);
      if (bank > 0.001) {
        const bedDepth = -1.0 - 1.4 * (1.0 - rf);
        h = lerp(h, this.waterLevel + bedDepth, bank * bank * 0.96);
      }
    }

    return h;
  }

  /**
   * Surface normal via central differences. Used for slope-aware placement and
   * for orienting scattered rocks and debris to the ground.
   */
  normal(x, z, eps = 0.75, out = { x: 0, y: 1, z: 0 }) {
    const hL = this.height(x - eps, z);
    const hR = this.height(x + eps, z);
    const hD = this.height(x, z - eps);
    const hU = this.height(x, z + eps);
    // Gradient of the heightfield; cross product simplifies to this form.
    let nx = hL - hR;
    let ny = 2 * eps;
    let nz = hD - hU;
    const len = Math.hypot(nx, ny, nz) || 1;
    out.x = nx / len;
    out.y = ny / len;
    out.z = nz / len;
    return out;
  }

  /** Slope as 0 (flat) .. 1 (vertical). */
  slope(x, z, eps = 0.75) {
    const n = this.normal(x, z, eps, this._tmpN || (this._tmpN = { x: 0, y: 1, z: 0 }));
    return clamp(1 - n.y, 0, 1);
  }

  /**
   * Moisture 0..1. Combines a broad climate band with proximity to water, so
   * riverbanks are reliably lush regardless of the climate noise.
   */
  moisture(x, z) {
    const climate = norm01(fbm(this.nMoisture, x * 0.0008, z * 0.0008, 4));
    const rf = this.riverField(x, z);
    const nearWater = 1 - smoothstep(0.0, 0.5, rf);
    // Elevation thresholds are relative to mean ground level, not absolute.
    // Absolute values would sit below the whole landmass and read as constant.
    const rel = this.height(x, z) - this.landBase;
    // Low ground collects water; high ground sheds it.
    const lowland = 1 - smoothstep(-16, 18, rel);
    return clamp(climate * 0.55 + nearWater * 0.55 + lowland * 0.2, 0, 1);
  }

  /** Temperature proxy 0..1, mainly used to shift foliage hue by region. */
  temperature(x, z) {
    const t = norm01(fbm(this.nTemp, x * 0.0006 + 40.0, z * 0.0006 - 12.0, 3));
    // Elevation cools things down, which desaturates high foliage. Relative to
    // mean ground level for the same reason as moisture().
    const rel = this.height(x, z) - this.landBase;
    return clamp(t - smoothstep(0, 48, rel) * 0.35, 0, 1);
  }

  /**
   * Full environmental sample. Scatter code wants several of these values at
   * once; batching avoids recomputing height three times per candidate.
   */
  sample(x, z, out = {}) {
    out.height = this.height(x, z);
    out.slope = this.slope(x, z);
    out.moisture = this.moisture(x, z);
    out.temperature = this.temperature(x, z);
    out.river = this.riverField(x, z);
    out.clearing = this.clearingField(x, z);
    out.rock = this.rockField(x, z);
    out.underwater = out.height < this.waterLevel;
    /**
     * Elevation relative to mean ground level, in metres: negative in basins,
     * positive on ridges, roughly [-25, +45].
     *
     * Scatter rules must weight against this rather than `height`. Absolute
     * elevation is meaningless to a placement rule — it shifts wholesale
     * whenever landBase or the amplitudes are retuned, silently saturating
     * every threshold written against it.
     */
    out.elevation = out.height - this.landBase;
    out.biome = this.biomeAt(out);
    return out;
  }

  /**
   * Classify a sampled point into a named biome. These names drive scatter
   * weights; the transitions are intentionally soft because the weights
   * themselves blend rather than switching hard at a boundary.
   */
  biomeAt(s) {
    if (s.underwater) return 'water';
    if (s.slope > 0.55) return 'cliff';
    if (s.river < 0.16) return 'shore';
    if (s.moisture > 0.66 && s.river < 0.45) return 'wetland';
    if (s.clearing > 0.5) return 'clearing';
    if (s.rock > 0.62) return 'rocky';
    if (s.moisture > 0.55) return 'mossy';
    return 'forest';
  }

  /**
   * Find a spot where the terrain drops sharply near the river, which is where
   * a waterfall reads as natural. Searched once and cached.
   *
   * Deliberately a bounded scan rather than a solver: it runs at load, and a
   * "good enough" ledge is indistinguishable from an optimal one in practice.
   */
  findWaterfallSite(searchRadius = 420, samples = 2400) {
    if (this._waterfall) return this._waterfall;
    let best = null;
    // Golden-angle spiral gives even coverage without a nested loop.
    const golden = Math.PI * (3 - Math.sqrt(5));
    for (let i = 0; i < samples; i++) {
      const t = i / samples;
      const r = 90 + Math.sqrt(t) * searchRadius;
      const a = i * golden;
      const x = Math.cos(a) * r;
      const z = Math.sin(a) * r;
      const rf = this.riverField(x, z);
      if (rf > 0.3) continue; // must be in or beside the channel
      const slope = this.slope(x, z, 2.5);
      const h = this.height(x, z);
      // Want steep ground with real height above the water plane to fall from.
      // Scored on height above water, capped so a merely tall site cannot
      // outrank a genuinely steep one.
      // Normalised against a "tall enough to read as a waterfall" reference
      // rather than an absolute metre cap. An absolute cap silently becomes
      // unreachable — and the term stops normalising anything — as soon as the
      // terrain amplitudes or landBase are retuned.
      const drop = clamp((h - this.waterLevel) / this.goodFallHeight, 0, 1);
      const score = slope * 2.0 + drop * 1.4 - rf;
      if (!best || score > best.score) best = { x, z, h, slope, score };
    }
    // Fall back to a fixed offset if the scan found nothing usable.
    if (!best) best = { x: 160, z: -140, h: this.height(160, -140), slope: 0.4, score: 0 };
    this._waterfall = best;
    return best;
  }
}
