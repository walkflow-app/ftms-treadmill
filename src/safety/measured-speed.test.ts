import { describe, expect, it } from 'vitest';
import { CONFIRM_MS, MeasuredSpeed } from './measured-speed.ts';

const STEP = 0.5;
const measured = () => new MeasuredSpeed(20, 3000);

describe('MeasuredSpeed', () => {
  it('two readings that agree, CONFIRM_MS apart, confirm the lower of the two', () => {
    const m = measured();
    expect(m.note(4.4, 0, STEP)).toBe('plausible');
    expect(m.note(4, CONFIRM_MS - 1, STEP)).toBe('plausible');
    expect(m.confirmed).toBeNull();
    expect(m.note(4.2, CONFIRM_MS, STEP)).toBe('confirmed');
    expect(m.confirmed).toEqual({ kmh: 4.2, at: CONFIRM_MS });
    expect(m.note(4.6, CONFIRM_MS + 500, STEP)).toBe('confirmed');
    expect(m.confirmed?.kmh).toBe(4.4);
  });

  it('a time that is no number confirms nothing: two readings must be shown to be apart', () => {
    const m = measured();
    m.note(5, Number.NaN, STEP);
    expect(m.note(5, 10_000, STEP)).toBe('plausible');
    expect(m.note(5, Number.NaN, STEP)).toBe('plausible');
    expect(m.confirmed).toBeNull();
  });

  it('a reading more than maxStep away starts anew and ends an older confirmation', () => {
    const m = measured();
    m.note(4, 0, STEP);
    m.note(4, 1000, STEP);
    expect(m.note(5, 2000, STEP)).toBe('plausible');
    expect(m.confirmed).toBeNull();
    expect(m.note(5, 2999, STEP)).toBe('plausible');
    expect(m.note(5, 3000, STEP)).toBe('confirmed');
  });

  it.each([Number.NaN, Number.POSITIVE_INFINITY, -0.1, 20.1, 655.35])('%s is no speed: it confirms nothing and the next reading starts anew', kmh => {
    const m = measured();
    m.note(4, 0, STEP);
    expect(m.note(kmh, 500, STEP)).toBe('implausible');
    expect(m.fresh(500)).toEqual({ kmh, at: 500 });
    expect(m.freshPlausible(500)).toBeNull();
    expect(m.note(4, 1000, STEP)).toBe('plausible');
    expect(m.note(4, 2000, STEP)).toBe('confirmed');
  });

  it('readings too far apart do not agree', () => {
    const m = measured();
    m.note(4, 0, STEP);
    expect(m.note(4, 3001, STEP)).toBe('plausible');
  });

  it('a reading and a confirmation count as current for freshMs, then only `any` and `confirmed` still know them', () => {
    const m = measured();
    m.note(4, 0, STEP);
    m.note(4, 1000, STEP);
    for (const r of [m.fresh(3999), m.freshPlausible(3999), m.freshConfirmed(3999)]) expect(r).toEqual({ kmh: 4, at: 1000 });
    expect([m.fresh(4000), m.freshPlausible(4000), m.freshConfirmed(4000)]).toEqual([null, null, null]);
    expect(m.any).toBe(true);
    expect(m.confirmed).toEqual({ kmh: 4, at: 1000 });
  });

  it('clear forgets everything, also the start of a confirmation', () => {
    const m = measured();
    m.note(4, 0, STEP);
    m.note(4, 1000, STEP);
    m.clear();
    expect([m.any, m.fresh(1000), m.confirmed]).toEqual([false, null, null]);
    expect(m.note(4, 2000, STEP)).toBe('plausible');
  });
});
