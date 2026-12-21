// The wait after a stop: the belt still moves, and its readings must not be taken for a new run. Observes only, never sends;
// SpeedGovernor holds every speed while it is active. No DOM.

import { MOVING_KMH, STANDING_KMH } from './belt-phase.ts';
import { CONFIRM_MS, EPS, type Reading } from './measured-speed.ts';

/**
 * After a stop, the belt counts as running again (no longer coasting) only on readings over at least this long that never
 * go down and rise at least once: a stopping belt can report its old speed for a while (reporting lag) or hold a value for a
 * second or more while it decelerates (a plateau), but it does not rise (#25)
 */
const RUNNING_CONFIRM_MS = 3000;
/** ... and at least this many readings in that run */
const RUNNING_CONFIRM_READINGS = 3;
/**
 * ... and the latest at least this much above the first: one reading that jitters up (3.0, 3.0, 3.1) while the belt still
 * slows down is no rise. A belt restarted on the treadmill runs up from standing, so it rises well past this in 3 s.
 */
const RUNNING_RISE_KMH = 0.5;

/**
 * After a stop the belt decelerates through readings above MOVING_KMH: that is no new run. The wait ends when the belt
 *
 * - was seen standing, confirmed like a speed: readings below STANDING_KMH at least CONFIRM_MS apart with none above in
 *   between, so one spurious 0.0 during the coast-down (#49) does not end it. From then on a belt that moves is a new run (a
 *   Start, or a belt started on the treadmill);
 * - is seen running again: at least RUNNING_CONFIRM_READINGS readings at or above MOVING_KMH over at least
 *   RUNNING_CONFIRM_MS, none lower than the one before (gaps of at most freshMs), the latest at least RUNNING_RISE_KMH above
 *   the first. Equal readings alone are not enough (see RUNNING_CONFIRM_MS). A belt restarted on the console runs up from
 *   standing, so it rises, even if no reading below STANDING_KMH and no "started" came.
 */
export class CoastDown {
  private waiting = false;
  /** When the readings below STANDING_KMH began (none above it since); null: the last reading was above */
  private standingSince: number | null = null;
  /** A possible run of a restarted belt: its first and latest reading and how many it has; null: none */
  private run: { first: Reading; last: Reading; count: number } | null = null;

  /** `freshMs`: a longer gap between two readings starts the run anew */
  constructor(private readonly freshMs: number) {}

  /** A stop was sent or reported and the belt was not seen standing or running again since */
  get active(): boolean { return this.waiting; }

  /** A stop: the wait begins, or begins anew */
  begin(): void {
    this.end();
    this.waiting = true;
  }

  end(): void {
    this.waiting = false;
    this.standingSince = null;
    this.run = null;
  }

  /** A plausible reading. Tells what ended the wait, null: nothing (it goes on, or there is none) */
  note(kmh: number, at: number): 'standing' | 'running' | null {
    if (!this.waiting) return null;
    if (kmh >= STANDING_KMH) this.standingSince = null;
    else if (this.standingSince === null) this.standingSince = at;
    else if (at - this.standingSince >= CONFIRM_MS) {
      this.end();
      return 'standing';
    }
    const r = this.run;
    if (kmh < MOVING_KMH) this.run = null;
    else if (r === null || at - r.last.at > this.freshMs || kmh < r.last.kmh - EPS) {
      this.run = { first: { kmh, at }, last: { kmh, at }, count: 1 }; // lower than before: it may slow down, start here
    } else {
      r.last = { kmh, at };
      r.count++;
      if (r.count >= RUNNING_CONFIRM_READINGS && at - r.first.at >= RUNNING_CONFIRM_MS && kmh >= r.first.kmh + RUNNING_RISE_KMH - EPS) {
        this.end();
        return 'running';
      }
    }
    return null;
  }
}
