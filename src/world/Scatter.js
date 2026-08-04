import { makeRNG, clamp, smoothstep } from '../core/Noise.js';

/**
 * Placement sampling.
 *
 * Two ideas do most of the work here:
 *
 *  1. Poisson-disk sampling instead of uniform random. Uniform random placement
 *     produces visible clumps and bald patches — the eye reads both as errors.
 *     Poisson guarantees a minimum spacing, which is what natural growth looks
 *     like since plants compete for the same light and water.
 *
 *  2. Deterministic per-chunk seeding. A chunk generates the same layout every
 *     time it streams in, so walking away and back does not reshuffle the
 *     forest. This is non-negotiable for a streaming world.
 */

/**
 * Bridson's Poisson-disk sampling over a rectangle.
 *
 * Runs in O(n) with a background grid. `radius` is the minimum distance between
 * any two samples.
 *
 * @param {number} width
 * @param {number} height
 * @param {number} radius
 * @param {function} rng      seeded random source
 * @param {number} k          candidates per active point (30 is Bridson's default)
 * @returns {Array<[number, number]>}
 */
export function poissonDisk(width, height, radius, rng, k = 24) {
  const cellSize = radius / Math.SQRT2;
  const gw = Math.ceil(width / cellSize);
  const gh = Math.ceil(height / cellSize);
  const grid = new Int32Array(gw * gh).fill(-1);
  const points = [];
  const active = [];
  const r2 = radius * radius;

  const insert = (x, y) => {
    const idx = points.length;
    points.push([x, y]);
    active.push(idx);
    const gx = Math.floor(x / cellSize);
    const gy = Math.floor(y / cellSize);
    grid[gy * gw + gx] = idx;
    return idx;
  };

  const isValid = (x, y) => {
    if (x < 0 || y < 0 || x >= width || y >= height) return false;
    const gx = Math.floor(x / cellSize);
    const gy = Math.floor(y / cellSize);
    // Two cells of margin is enough: a violating point cannot be further away.
    const x0 = Math.max(0, gx - 2);
    const x1 = Math.min(gw - 1, gx + 2);
    const y0 = Math.max(0, gy - 2);
    const y1 = Math.min(gh - 1, gy + 2);
    for (let yy = y0; yy <= y1; yy++) {
      for (let xx = x0; xx <= x1; xx++) {
        const idx = grid[yy * gw + xx];
        if (idx === -1) continue;
        const dx = points[idx][0] - x;
        const dy = points[idx][1] - y;
        if (dx * dx + dy * dy < r2) return false;
      }
    }
    return true;
  };

  insert(rng() * width, rng() * height);

  while (active.length > 0) {
    const ai = Math.floor(rng() * active.length);
    const [px, py] = points[active[ai]];
    let placed = false;

    for (let i = 0; i < k; i++) {
      const angle = rng() * Math.PI * 2;
      // Annulus between r and 2r — the standard Bridson candidate ring.
      const dist = radius * (1 + rng());
      const nx = px + Math.cos(angle) * dist;
      const ny = py + Math.sin(angle) * dist;
      if (isValid(nx, ny)) {
        insert(nx, ny);
        placed = true;
        break;
      }
    }

    if (!placed) {
      // Swap-remove: order does not matter and this avoids an O(n) splice.
      active[ai] = active[active.length - 1];
      active.pop();
    }
  }

  return points;
}

/**
 * Scatter rule: describes where one kind of object may appear and how likely it
 * is at a given sample point.
 *
 * Weights are continuous functions of the environment rather than hard biome
 * switches, so regions blend into one another instead of ending at a line.
 */
export class ScatterRule {
  constructor({
    name,
    spacing,
    weight,
    maxSlope = 0.55,
    minHeight = -Infinity,
    maxHeight = Infinity,
    allowUnderwater = false,
    minRiverDist = 0,
    clusterStrength = 0,
    clusterScale = 0.05,
    jitterScale = [0.8, 1.25],
    alignToSlope = 0,
    sinkDepth = 0,
  }) {
    this.name = name;
    this.spacing = spacing;
    this.weight = weight;
    this.maxSlope = maxSlope;
    this.minHeight = minHeight;
    this.maxHeight = maxHeight;
    this.allowUnderwater = allowUnderwater;
    this.minRiverDist = minRiverDist;
    this.clusterStrength = clusterStrength;
    this.clusterScale = clusterScale;
    this.jitterScale = jitterScale;
    this.alignToSlope = alignToSlope;
    this.sinkDepth = sinkDepth;
  }

  /** Hard rejections before the (more expensive) weight function runs. */
  passes(s) {
    if (!this.allowUnderwater && s.underwater) return false;
    if (s.slope > this.maxSlope) return false;
    if (s.height < this.minHeight || s.height > this.maxHeight) return false;
    if (s.river < this.minRiverDist) return false;
    return true;
  }

  /** Probability 0..1 that an object appears at this sample. */
  probability(s, clusterNoise) {
    let p = this.weight(s);
    if (this.clusterStrength > 0 && clusterNoise !== undefined) {
      // Bias toward clumps: multiply by a smoothed noise field so the same rule
      // produces thickets and gaps rather than an even sprinkle.
      const c = smoothstep(0.35, 0.75, clusterNoise);
      p *= 1 - this.clusterStrength + this.clusterStrength * c * 1.6;
    }
    return clamp(p, 0, 1);
  }
}

/**
 * Generate placements for one rule inside one chunk.
 *
 * @returns {Array<{x, z, y, scale, rotation, tilt, sample}>}
 */
export function scatterChunk(rule, chunk, sampler, clusterNoise, densityScale = 1) {
  const size = chunk.size;
  const originX = chunk.cx * size;
  const originZ = chunk.cz * size;

  // Seed from chunk coordinates and rule name: deterministic, and different
  // rules do not land on identical point sets.
  const seed =
    (chunk.cx * 73856093) ^ (chunk.cz * 19349663) ^ hashString(rule.name);
  const rng = makeRNG(seed >>> 0);

  // Wider spacing at lower density keeps the distribution even instead of
  // thinning it by random rejection, which would reintroduce clumping.
  const spacing = rule.spacing / Math.sqrt(Math.max(0.05, densityScale));
  const candidates = poissonDisk(size, size, spacing, rng);

  const results = [];
  const s = {};

  for (const [lx, lz] of candidates) {
    const wx = originX + lx;
    const wz = originZ + lz;
    sampler.sample(wx, wz, s);
    if (!rule.passes(s)) continue;

    const cn = clusterNoise
      ? clusterNoise.noise2D(wx * rule.clusterScale, wz * rule.clusterScale) * 0.5 + 0.5
      : 0.5;

    if (rng() > rule.probability(s, cn)) continue;

    const [sMin, sMax] = rule.jitterScale;
    results.push({
      x: wx,
      z: wz,
      y: s.height - rule.sinkDepth,
      scale: sMin + rng() * (sMax - sMin),
      rotation: rng() * Math.PI * 2,
      // Tilt toward the surface normal for objects that should sit flush.
      tilt: rule.alignToSlope,
      variant: Math.floor(rng() * 1024),
      sample: {
        moisture: s.moisture,
        temperature: s.temperature,
        slope: s.slope,
        biome: s.biome,
        river: s.river,
      },
    });
  }

  return results;
}

function hashString(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/**
 * The rule set for the whole forest. This is the tuning surface for how the
 * world reads: which regions feel dense, where mushrooms cluster, how often a
 * fallen log appears.
 */
export function createScatterRules() {
  return {
    // --- trees ---------------------------------------------------------
    pine: new ScatterRule({
      name: 'pine',
      spacing: 7.5,
      maxSlope: 0.42,
      minRiverDist: 0.22,
      clusterStrength: 0.65,
      clusterScale: 0.012,
      jitterScale: [0.75, 1.35],
      // Pines dominate drier, higher, cooler ground.
      weight: (s) =>
        (1 - s.clearing * 0.85) *
        (0.35 + (1 - s.moisture) * 0.65) *
        (0.4 + smoothstep(-8, 20, s.elevation) * 0.6) *
        (1 - s.temperature * 0.3),
    }),

    oak: new ScatterRule({
      name: 'oak',
      spacing: 11.0,
      maxSlope: 0.35,
      minRiverDist: 0.24,
      clusterStrength: 0.45,
      clusterScale: 0.009,
      jitterScale: [0.8, 1.3],
      // Oaks like warm, moderately moist, lower ground.
      weight: (s) =>
        (1 - s.clearing * 0.7) *
        (0.3 + s.moisture * 0.55) *
        (0.35 + s.temperature * 0.65) *
        (1 - smoothstep(8, 42, s.elevation)),
    }),

    birch: new ScatterRule({
      name: 'birch',
      spacing: 6.0,
      maxSlope: 0.4,
      minRiverDist: 0.18,
      // Birches grow in tight stands — high cluster strength is the point.
      clusterStrength: 0.85,
      clusterScale: 0.02,
      jitterScale: [0.8, 1.25],
      weight: (s) =>
        (1 - s.clearing * 0.5) * (0.25 + s.moisture * 0.6) * (0.5 + (1 - s.rock) * 0.5),
    }),

    ancient: new ScatterRule({
      name: 'ancient',
      // Very wide spacing: these are landmarks, and landmarks stop working when
      // there are many of them.
      spacing: 46.0,
      maxSlope: 0.3,
      minRiverDist: 0.3,
      clusterStrength: 0.2,
      clusterScale: 0.005,
      jitterScale: [0.85, 1.3],
      weight: (s) => 0.5 * (1 - s.clearing * 0.6) * (0.4 + s.moisture * 0.6),
    }),

    // --- large props ----------------------------------------------------
    boulder: new ScatterRule({
      name: 'boulder',
      spacing: 15.0,
      maxSlope: 0.75,
      allowUnderwater: true,
      clusterStrength: 0.7,
      clusterScale: 0.014,
      jitterScale: [0.6, 2.2],
      sinkDepth: 0.5,
      alignToSlope: 0.55,
      weight: (s) => 0.22 + s.rock * 0.75 + s.slope * 0.5,
    }),

    rock: new ScatterRule({
      name: 'rock',
      spacing: 3.4,
      maxSlope: 0.8,
      allowUnderwater: true,
      clusterStrength: 0.6,
      clusterScale: 0.03,
      jitterScale: [0.35, 1.5],
      sinkDepth: 0.12,
      alignToSlope: 0.8,
      // Rocks accumulate on steep ground and in river beds.
      weight: (s) => 0.15 + s.rock * 0.5 + s.slope * 0.6 + (1 - smoothstep(0, 0.25, s.river)) * 0.5,
    }),

    fallenLog: new ScatterRule({
      name: 'fallenLog',
      spacing: 26.0,
      maxSlope: 0.3,
      minRiverDist: 0.15,
      clusterStrength: 0.3,
      jitterScale: [0.7, 1.4],
      sinkDepth: 0.15,
      alignToSlope: 0.7,
      weight: (s) => 0.35 * (1 - s.clearing * 0.7) * (0.4 + s.moisture * 0.6),
    }),

    stump: new ScatterRule({
      name: 'stump',
      spacing: 30.0,
      maxSlope: 0.32,
      clusterStrength: 0.2,
      jitterScale: [0.7, 1.3],
      sinkDepth: 0.1,
      weight: (s) => 0.28 * (1 - s.clearing * 0.5),
    }),

    rootArch: new ScatterRule({
      name: 'rootArch',
      spacing: 9.0,
      maxSlope: 0.35,
      clusterStrength: 0.5,
      clusterScale: 0.04,
      jitterScale: [0.6, 1.5],
      sinkDepth: 0.05,
      alignToSlope: 0.9,
      weight: (s) => 0.3 * (0.3 + s.moisture * 0.7) * (1 - s.clearing * 0.6),
    }),

    // --- ground cover ---------------------------------------------------
    fern: new ScatterRule({
      name: 'fern',
      spacing: 1.5,
      maxSlope: 0.45,
      clusterStrength: 0.8,
      clusterScale: 0.025,
      // Upper bound kept near 1: buildFern already produces fronds up to 1.25m,
      // and scaling those by 1.6 gives two-metre ferns that tower over the
      // undergrowth they are meant to be part of.
      jitterScale: [0.55, 1.05],
      // Ground cover needs a sink even though it "sits on" the surface: the
      // terrain curves between an object's centre and the edge of its
      // footprint, so a base placed exactly at the sampled height leaves a
      // visible gap on anything but perfectly flat ground.
      sinkDepth: 0.09,
      // Ferns want shade and damp: strongly keyed to moisture, suppressed in
      // clearings where direct sun would dry them out.
      weight: (s) =>
        (0.1 + s.moisture * 0.9) * (1 - s.clearing * 0.75) * (1 - smoothstep(10, 38, s.elevation)),
    }),

    grassTuft: new ScatterRule({
      name: 'grassTuft',
      spacing: 1.1,
      maxSlope: 0.5,
      clusterStrength: 0.55,
      clusterScale: 0.03,
      jitterScale: [0.6, 1.5],
      sinkDepth: 0.07,
      // Inverse of ferns: grass takes the open ground.
      weight: (s) => (0.2 + s.clearing * 0.8) * (0.35 + s.moisture * 0.5),
    }),

    mushroom: new ScatterRule({
      name: 'mushroom',
      spacing: 1.3,
      maxSlope: 0.4,
      // Very tight clustering — mushrooms appear in rings and patches or not at all.
      clusterStrength: 0.95,
      clusterScale: 0.09,
      // Scale range tightened: the old 1.8 upper bound produced mushrooms the
      // size of tree stumps, which broke the sense of scale badly.
      jitterScale: [0.5, 1.05],
      sinkDepth: 0.03,
      weight: (s) => (s.moisture > 0.5 ? 0.55 : 0.08) * (1 - s.clearing * 0.85),
    }),

    flower: new ScatterRule({
      name: 'flower',
      spacing: 1.0,
      maxSlope: 0.4,
      clusterStrength: 0.9,
      clusterScale: 0.06,
      jitterScale: [0.7, 1.4],
      sinkDepth: 0.03,
      weight: (s) => (0.12 + s.clearing * 0.7) * (0.3 + s.temperature * 0.7),
    }),

    stick: new ScatterRule({
      name: 'stick',
      spacing: 1.6,
      maxSlope: 0.5,
      clusterStrength: 0.4,
      clusterScale: 0.05,
      jitterScale: [0.6, 1.6],
      sinkDepth: 0.02,
      alignToSlope: 1.0,
      weight: (s) => 0.4 * (1 - s.clearing * 0.4),
    }),
  };
}
