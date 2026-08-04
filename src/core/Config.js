/**
 * Central tuning knobs and device quality tiers.
 *
 * Anything a technical artist would want to nudge lives here rather than being
 * buried in a system. The quality presets are multipliers rather than absolute
 * values so a single change to a base count scales every tier consistently.
 */

export const CONFIG = {
  seed: 20260804,

  chunk: {
    size: 96, // metres per chunk edge
    segments: 48, // vertices per edge at LOD0
  },

  world: {
    viewDistance: 5, // chunk radius kept resident at ultra
    fogColor: 0x9fb3a8,
    skyTop: 0x5f86b8,
    skyBottom: 0xc9d6cf,
  },

  player: {
    eyeHeight: 1.72,
    walkSpeed: 3.6,
    sprintSpeed: 7.4,
    jumpVelocity: 5.2,
    gravity: -18.0,
    accel: 42.0,
    damping: 11.0,
    // Slopes steeper than this cannot be climbed; the player slides.
    maxSlopeCos: 0.55,
  },

  sun: {
    // Golden hour: low elevation, warm colour, long shadows.
    elevationDeg: 14.0,
    azimuthDeg: 118.0,
    color: 0xffd6a0,
    intensity: 4.2,
    ambientColor: 0x9dbcd4,
    ambientIntensity: 0.55,
  },
};

/**
 * Quality tiers. `resolutionScale` multiplies devicePixelRatio, the rest are
 * density multipliers consumed by the vegetation and particle systems.
 */
export const QUALITY_TIERS = {
  ultra: {
    name: 'ultra',
    resolutionScale: 1.0,
    maxPixelRatio: 2.0,
    viewDistance: 5,
    shadowMapSize: 2048,
    shadows: true,
    grassDensity: 1.0,
    grassRadius: 62,
    treeDensity: 1.0,
    detailDensity: 1.0,
    particleDensity: 1.0,
    bloom: true,
    ssao: true,
    antialias: 'smaa',
    waterReflection: true,
    godRays: true,
  },
  high: {
    name: 'high',
    resolutionScale: 1.0,
    maxPixelRatio: 1.75,
    viewDistance: 4,
    shadowMapSize: 2048,
    shadows: true,
    grassDensity: 0.7,
    grassRadius: 50,
    treeDensity: 0.85,
    detailDensity: 0.75,
    particleDensity: 0.75,
    bloom: true,
    ssao: true,
    antialias: 'fxaa',
    waterReflection: true,
    godRays: true,
  },
  medium: {
    name: 'medium',
    resolutionScale: 0.9,
    maxPixelRatio: 1.5,
    viewDistance: 3,
    shadowMapSize: 1024,
    shadows: true,
    grassDensity: 0.4,
    grassRadius: 38,
    treeDensity: 0.7,
    detailDensity: 0.45,
    particleDensity: 0.5,
    bloom: true,
    ssao: false,
    antialias: 'fxaa',
    waterReflection: false,
    godRays: true,
  },
  low: {
    name: 'low',
    resolutionScale: 0.75,
    maxPixelRatio: 1.25,
    viewDistance: 2,
    shadowMapSize: 512,
    shadows: false,
    grassDensity: 0.18,
    grassRadius: 26,
    treeDensity: 0.5,
    detailDensity: 0.22,
    particleDensity: 0.25,
    bloom: false,
    ssao: false,
    antialias: 'none',
    waterReflection: false,
    godRays: false,
  },
};

export const TIER_ORDER = ['low', 'medium', 'high', 'ultra'];

/**
 * Guess a starting tier from the device. This is only a starting point — the
 * adaptive quality manager measures real frame times and corrects within a few
 * seconds, which matters because UA sniffing is unreliable on Android.
 */
export function detectTier() {
  const ua = navigator.userAgent || '';
  const isMobile = /Android|iPhone|iPad|iPod|Mobile|Silk|Kindle/i.test(ua);
  const cores = navigator.hardwareConcurrency || (isMobile ? 4 : 8);
  const mem = navigator.deviceMemory || (isMobile ? 4 : 8);

  if (isMobile) {
    // Even strong phones are thermally limited; start conservative and let the
    // adaptive manager raise quality if frames are cheap.
    if (cores >= 8 && mem >= 6) return 'medium';
    return 'low';
  }
  if (cores >= 12 && mem >= 16) return 'ultra';
  if (cores >= 8 && mem >= 8) return 'high';
  if (cores >= 4) return 'medium';
  return 'low';
}

export const IS_TOUCH =
  typeof window !== 'undefined' &&
  ('ontouchstart' in window || (navigator.maxTouchPoints || 0) > 0);
