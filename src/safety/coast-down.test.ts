import { describe, expect, it } from 'vitest';
import { CoastDown } from './coast-down.ts';

/** A wait after a stop, given one reading per second; tells what each said */
function readings(speeds: number[], stepMs = 1000) {
  const c = new CoastDown(3000);
  c.begin();
  return { c, said: speeds.map((kmh, i) => c.note(kmh, i * stepMs)) };
}

describe('CoastDown', () => {
  it('without a stop there is no wait and nothing to end', () => {
    const c = new CoastDown(3000);
    expect(c.active).toBe(false);
    expect([c.note(0, 0), c.note(0, 1000)]).toEqual([null, null]);
  });

  it('two readings of a standing belt, a second apart, end it; it says so once', () => {
    const { c, said } = readings([3, 1, 0, 0, 0]);
    expect(said).toEqual([null, null, null, 'standing', null]);
    expect(c.active).toBe(false);
  });

  it('one 0.0 while the belt slows down does not (#49)', () => {
    const { c, said } = readings([3, 0, 2.5, 0, 2]);
    expect(said).toEqual([null, null, null, null, null]);
    expect(c.active).toBe(true);
  });

  it.each([
    ['falls', [4, 3.5, 3, 2.5, 2, 1.5]],
    ['keeps its old speed', [4, 4, 4, 4, 4, 4]],
    ['jitters up once by less than 0.5', [3, 3, 3, 3.1, 3.4]],
    ['rises, but with more than 3 s between the readings (a gap)', [1, 1.4, 1.8, 2.2]],
  ])('a belt that %s goes on coasting', (name, speeds) => {
    expect(readings(speeds, name.includes('gap') ? 3001 : 1000).c.active).toBe(true);
  });

  it('a belt that rises by 0.5 in three seconds runs again', () => {
    const { c, said } = readings([2, 1, 1.2, 1.4, 1.5]);
    expect(said).toEqual([null, null, null, null, 'running']);
    expect(c.active).toBe(false);
  });

  it('two readings are not enough to run again, however far they rise', () => {
    expect(readings([2, 3], 3000).c.active).toBe(true);
  });

  it('the run up counts from the first moving reading, not from a standing one before', () => {
    const { c, said } = readings([0, 1, 1, 1]);
    expect(said).toEqual([null, null, null, null]);
    expect(c.active).toBe(true);
  });

  it('a new stop begins the wait anew: readings before it count for nothing', () => {
    const { c } = readings([1, 1.2, 1.4]);
    c.begin();
    expect([c.note(1.6, 3000), c.note(0, 4000)]).toEqual([null, null]);
    c.begin();
    expect(c.note(0, 5000)).toBeNull();
    expect(c.note(0, 6000)).toBe('standing');
  });
});
