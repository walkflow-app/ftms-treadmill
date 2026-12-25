// What the treadmill reports as its speed, and what of it may be believed: the latest reading, and the speed two readings
// agree on. Observes only, never sends; SpeedGovernor decides what follows from it. No DOM.

/** Tolerance for comparing speeds */
export const EPS = 1e-9;

export interface Reading { kmh: number; at: number }

/**
 * A reading that differs from the last command by more than maxStep counts only once a second reading, at least this long
 * after the first, agrees with it: one wrong reading (a treadmill that sends 0xFFFF = 655.35 km/h) must not become a step.
 */
export const CONFIRM_MS = 1000;

/**
 * - anchor: first reading of a possible confirmation. Set by a plausible reading that does not agree with it; cleared by an
 *   implausible reading and clear().
 * - confirmed: the lower of two readings that agree, at least CONFIRM_MS apart: the only base above the last command.
 *   Cleared by a plausible reading more than maxStep away from it, and clear().
 */
export class MeasuredSpeed {
  private latest: Reading | null = null;
  private anchor: Reading | null = null;
  private agreed: Reading | null = null;

  /** `maxKmh`: no belt is faster; `freshMs`: for this long a reading counts as current */
  constructor(private readonly maxKmh: number, private readonly freshMs: number) {}

  /** implausible: not a speed a belt has, it does not even tell whether the belt moves. confirmed: it agrees with one before */
  note(kmh: number, at: number, maxStep: number): 'implausible' | 'plausible' | 'confirmed' {
    this.latest = { kmh, at };
    if (!this.isPlausible(kmh)) {
      this.anchor = null;
      return 'implausible';
    }
    // A newer reading that is somewhere else than what was confirmed: the belt has moved on, the confirmation is stale
    if (this.agreed && Math.abs(kmh - this.agreed.kmh) > maxStep + EPS) this.agreed = null;
    // The anchor stays where a confirmation started: a belt that drifts more than maxStep away from it starts a new anchor
    // (the conditions say what must hold, so a time that is NaN confirms nothing)
    if (this.anchor && Math.abs(kmh - this.anchor.kmh) <= maxStep + EPS && at - this.anchor.at <= this.freshMs) {
      if (at - this.anchor.at >= CONFIRM_MS) {
        // The lower of the two agreeing readings: one outlier up to maxStep above the other must not become the base
        this.agreed = { kmh: Math.min(kmh, this.anchor.kmh), at };
        return 'confirmed';
      }
    } else {
      this.anchor = { kmh, at };
    }
    return 'plausible';
  }

  /** Anything was reported since clear(), plausible or not */
  get any(): boolean { return this.latest !== null; }

  /** The latest reading while it counts as current, also an implausible one */
  fresh(now: number): Reading | null { return this.current(this.latest, now); }

  /** The latest reading while it counts as current, if a belt can have that speed */
  freshPlausible(now: number): Reading | null {
    const m = this.fresh(now);
    return m && this.isPlausible(m.kmh) ? m : null;
  }

  /** The speed two readings agreed on, however old */
  get confirmed(): Reading | null { return this.agreed; }

  /** The speed two readings agreed on, while it counts as current */
  freshConfirmed(now: number): Reading | null { return this.current(this.agreed, now); }

  clear(): void {
    this.latest = null;
    this.anchor = null;
    this.agreed = null;
  }

  private current(r: Reading | null, now: number): Reading | null { return r && now - r.at < this.freshMs ? r : null; }
  private isPlausible(kmh: number): boolean { return Number.isFinite(kmh) && kmh >= 0 && kmh <= this.maxKmh; }
}
