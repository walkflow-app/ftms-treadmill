// The treadmill's start countdown, and the start speed of a Start under way. Observes only, never sends; SpeedGovernor does not
// count the belt as moving while it is active. No DOM.

import { EPS, type Reading } from './measured-speed.ts';

/**
 * Training Status "Pre-Workout" (0x0e) is the treadmill's start countdown (sPad 500: 3 s), in which it reports a speed but
 * ignores Set Speed, answering OK (#38). The belt does not count as moving until the status changes, but at most this long
 * after it: a treadmill that never leaves it must not hold the ramp for ever. Above the library's start time (4.5 s) and the
 * 3 s of the sPad 500. A decision for the maintainer.
 */
const COUNTDOWN_MAX_MS = 8000;
/**
 * A reading this much above the start speed is still the start speed (#66). Safe only with both: it is not above
 * MAX_STEP_MIN, and the last command is still the start speed (atStartSpeed), so no lowered limit would act on such a reading
 */
const START_READING_SLACK_KMH = 0.1;

export class StartCountdown {
  private running = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  /**
   * The start speed of a Start that is being sent or just went out: until the countdown is over, readings up to it do not
   * show a belt that takes commands (#66)
   */
  private starting: Reading | null = null;

  /** The treadmill reports its countdown: its readings do not show a belt that takes commands */
  get active(): boolean { return this.running; }

  /** `onTimeout`: COUNTDOWN_MAX_MS have passed and no other status came */
  begin(onTimeout: () => void): void {
    this.running = true;
    this.timer = setTimeout(onTimeout, COUNTDOWN_MAX_MS);
  }

  /** false: there was none */
  end(): boolean {
    this.stopTimer();
    if (!this.running) return false;
    this.running = false;
    this.starting = null; // a Start has one countdown
    return true;
  }

  clear(): void {
    this.stopTimer();
    this.running = false;
    this.starting = null;
  }

  /** The start speed is being sent. Returns what to call if the treadmill did not take it */
  startSpeedSent(kmh: number, at: number): () => void {
    const mine = { kmh, at };
    this.starting = mine;
    return () => { if (this.starting === mine) this.starting = null; };
  }

  /**
   * A Start of the library is under way (at most COUNTDOWN_MAX_MS since its start speed), no faster speed was sent since and
   * no reading shows the belt faster. No limit is below the start speed, so holding then keeps no belt above a limit.
   */
  atStartSpeed(now: number, lastCommand: Reading | null, readings: (Reading | null)[]): boolean {
    const s = this.starting;
    if (!s || now - s.at >= COUNTDOWN_MAX_MS) return false;
    if (lastCommand && lastCommand.kmh > s.kmh + EPS) return false; // a ramp step or a speed from the console went out
    return readings.every(r => r === null || r.kmh <= s.kmh + START_READING_SLACK_KMH + EPS);
  }

  private stopTimer(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
  }
}
