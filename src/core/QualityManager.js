import { QUALITY_TIERS, TIER_ORDER, detectTier } from './Config.js';

/**
 * Adaptive quality manager.
 *
 * Device detection alone is unreliable — a flagship phone and a budget one
 * report the same core count, and a laptop on battery throttles hard. So the
 * starting tier is a guess and this class corrects it from measured frame time.
 *
 * The control loop is deliberately sluggish:
 *
 *  - a long sample window, so a single hitch never triggers a change
 *  - asymmetric thresholds, since dropping quality is urgent and raising it is
 *    not
 *  - a cooldown after every change, so the system cannot oscillate
 *  - an upward-change penalty that grows each time quality is lowered, which
 *    prevents the classic pump between two adjacent tiers
 *
 * A quality change is expensive (rebuilding the post chain, reallocating shadow
 * maps), so being slow to act is correct.
 */

const SAMPLE_WINDOW = 90; // frames per evaluation
const COOLDOWN_MS = 4000;

export class QualityManager {
  /**
   * @param {string|null} forcedTier  skip detection and adaptation if set
   */
  constructor(forcedTier = null) {
    this.auto = forcedTier === null;
    this.tierName = forcedTier || detectTier();
    this.quality = { ...QUALITY_TIERS[this.tierName] };

    this.frameTimes = [];
    this.lastChange = 0;
    // Grows each time we drop a tier; makes climbing back progressively harder.
    this.demotions = 0;

    /** Assigned by the app; called with the new quality object. */
    this.onChange = null;

    // Targets in milliseconds. 60fps = 16.7ms; we allow some headroom before
    // reacting so ordinary variance is ignored.
    this.targetFrameMs = 18.5;
    this.badFrameMs = 26.0; // ~38fps — drop quality
    this.goodFrameMs = 12.5; // ~80fps — room to raise
  }

  setTier(name) {
    if (!QUALITY_TIERS[name] || name === this.tierName) return false;
    this.tierName = name;
    this.quality = { ...QUALITY_TIERS[name] };
    this.lastChange = performance.now();
    this.frameTimes.length = 0;
    if (this.onChange) this.onChange(this.quality);
    return true;
  }

  setAuto(enabled) {
    this.auto = enabled;
    this.frameTimes.length = 0;
  }

  /** Feed one frame's duration in milliseconds. */
  update(frameMs) {
    if (!this.auto) return;

    // Ignore absurd frames: tab switches, GC pauses, first frame after a
    // quality change. Feeding these in would cause a cascade of demotions.
    if (frameMs > 200 || frameMs <= 0) return;

    this.frameTimes.push(frameMs);
    if (this.frameTimes.length < SAMPLE_WINDOW) return;

    const now = performance.now();
    if (now - this.lastChange < COOLDOWN_MS) {
      this.frameTimes.length = 0;
      return;
    }

    // Median rather than mean: one 300ms chunk-build spike should not
    // dominate the decision, and streaming produces exactly those spikes.
    const sorted = [...this.frameTimes].sort((a, b) => a - b);
    const median = sorted[Math.floor(sorted.length / 2)];
    // 95th percentile catches sustained stutter that the median hides.
    const p95 = sorted[Math.floor(sorted.length * 0.95)];

    this.frameTimes.length = 0;

    const idx = TIER_ORDER.indexOf(this.tierName);

    // --- demote -----------------------------------------------------------
    if ((median > this.badFrameMs || p95 > this.badFrameMs * 2.2) && idx > 0) {
      this.demotions++;
      this.setTier(TIER_ORDER[idx - 1]);
      return;
    }

    // --- promote -----------------------------------------------------------
    // Each past demotion raises the bar for climbing back, so a device that
    // cannot sustain a tier stops trying instead of oscillating forever.
    const promoteThreshold = this.goodFrameMs - this.demotions * 1.6;
    if (median < promoteThreshold && p95 < this.targetFrameMs && idx < TIER_ORDER.length - 1) {
      this.setTier(TIER_ORDER[idx + 1]);
    }
  }

  /** Current pixel ratio to use, combining tier scale and the device cap. */
  getPixelRatio() {
    const dpr = window.devicePixelRatio || 1;
    return Math.min(dpr, this.quality.maxPixelRatio) * this.quality.resolutionScale;
  }
}
