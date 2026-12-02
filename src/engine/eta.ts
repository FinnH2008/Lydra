/**
 * Pause-aware, smoothed ETA estimator based on real measured per-item duration
 * (blends EWMA recent speed with overall average and clamps single outliers).
 */
export class EtaTracker {
  private readonly alpha: number;
  private completed = 0;
  private activeElapsedSec = 0;
  private ewmaSec: number | null = null;

  constructor(alpha = 0.22) {
    this.alpha = alpha;
  }

  markStepStart(): number {
    return typeof performance !== 'undefined' ? performance.now() : Date.now();
  }

  recordStep(startedAtMs: number, remaining: number, items = 1): number {
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
    const dtSec = Math.max(0.001, (now - startedAtMs) / 1000);
    return this.recordDurationSec(dtSec, remaining, items);
  }

  recordDurationSec(dtSec: number, remaining: number, items = 1): number {
    if (items <= 0) return this.estimate(remaining);
    const safeDt = Math.max(0.001, dtSec);
    const perItem = safeDt / items;
    this.completed += items;
    this.activeElapsedSec += safeDt;
    if (this.ewmaSec === null) {
      this.ewmaSec = perItem;
    } else {
      const capped = Math.min(perItem, Math.max(this.ewmaSec * 3.0, 15.0));
      this.ewmaSec = this.alpha * capped + (1 - this.alpha) * this.ewmaSec;
    }
    return this.estimate(remaining);
  }

  estimate(remaining: number): number {
    if (remaining <= 0 || this.completed <= 0 || this.ewmaSec === null) return 0;
    const overallAvg = this.activeElapsedSec / this.completed;
    const rate =
      this.completed < 3 ? overallAvg : 0.65 * this.ewmaSec + 0.35 * overallAvg;
    const rawEta = remaining * rate;
    if (rawEta < 1) return 1;
    return Math.round(rawEta);
  }
}

/**
 * Formats ETA seconds into a calm, realistic German label without jittery seconds on long runs.
 */
export function formatEta(seconds: number, isRunning = false): string {
  if (!seconds || seconds <= 0) {
    return isRunning ? 'berechne …' : '0 s';
  }
  const rounded = Math.round(seconds);
  if (rounded < 60) return `${rounded} s`;
  if (rounded < 5 * 60) {
    const mins = Math.floor(rounded / 60);
    const secs = rounded % 60;
    return secs > 0 ? `${mins} Min. ${secs} s` : `${mins} Min.`;
  }
  const totalMins = Math.round(rounded / 60);
  if (totalMins < 60) return `${totalMins} Min.`;
  const hours = Math.floor(totalMins / 60);
  const remMins = totalMins % 60;
  if (hours < 24) {
    return remMins > 0 ? `${hours} Std. ${remMins} Min.` : `${hours} Std.`;
  }
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  return remHours > 0 ? `${days} Tg. ${remHours} Std.` : `${days} Tg.`;
}
