import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { StartCountdown } from './start-countdown.ts';

describe('StartCountdown', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('tells after 8 s that no other status came', () => {
    const c = new StartCountdown();
    const timeout = vi.fn();
    c.begin(timeout);
    vi.advanceTimersByTime(7999);
    expect(timeout).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(timeout).toHaveBeenCalledOnce();
  });

  it.each(['end', 'clear'] as const)('%s stops the timer', how => {
    const c = new StartCountdown();
    const timeout = vi.fn();
    c.begin(timeout);
    c[how]();
    expect(c.active).toBe(false);
    vi.advanceTimersByTime(20_000);
    expect(timeout).not.toHaveBeenCalled();
  });

  it('the start speed holds up to 0.1 above it, for 8 s, and not once a faster speed was sent', () => {
    const c = new StartCountdown();
    expect(c.atStartSpeed(0, null, [])).toBe(false);
    c.startSpeedSent(1, 0);
    const sent = { kmh: 1, at: 0 };
    expect(c.atStartSpeed(7999, sent, [null, { kmh: 1.1, at: 0 }])).toBe(true);
    expect(c.atStartSpeed(8000, sent, [])).toBe(false);
    expect(c.atStartSpeed(0, sent, [{ kmh: 1.2, at: 0 }])).toBe(false);
    expect(c.atStartSpeed(0, { kmh: 1.5, at: 0 }, [])).toBe(false);
  });

  it('a Start has one countdown; a status without one does not end the Start', () => {
    const c = new StartCountdown();
    c.startSpeedSent(1, 0);
    expect(c.end()).toBe(false);
    expect(c.atStartSpeed(0, null, [])).toBe(true);
    c.begin(() => {});
    expect(c.end()).toBe(true);
    expect(c.atStartSpeed(0, null, [])).toBe(false);
  });

  it('a start speed the treadmill did not take is forgotten, but not the one of a newer Start', () => {
    const c = new StartCountdown();
    const first = c.startSpeedSent(1, 0);
    const second = c.startSpeedSent(1, 10);
    first();
    expect(c.atStartSpeed(10, null, [])).toBe(true);
    second();
    expect(c.atStartSpeed(10, null, [])).toBe(false);
  });
});
