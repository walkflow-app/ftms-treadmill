import { describe, expect, it } from 'vitest';
import { le16, OP_SET_TARGET_HEART_RATE, RESULT, TRAINING } from './codes.ts';
import { dataView, OP, parseTrainingStatus } from './ftms.ts';

describe('protocol codes', () => {
  it('results are the numbers of the FTMS specification', () => {
    expect(RESULT).toEqual({ OK: 1, NOT_SUPPORTED: 2, INVALID_PARAMETER: 3, CONTROL_NOT_PERMITTED: 5 });
  });

  it('the training statuses are the ones the parser names', () => {
    const name = (status: number) => parseTrainingStatus(dataView([0, status]))?.text;
    expect(Object.values(TRAINING).map(name)).toEqual(['Idle', 'Manual Mode', 'Pre-Workout', 'Post-Workout']);
  });

  it('the heart rate command is none of the commands the library sends', () => {
    expect(OP_SET_TARGET_HEART_RATE).toBe(0x06);
    expect(Object.values(OP) as number[]).not.toContain(OP_SET_TARGET_HEART_RATE);
  });

  it('le16 writes the low byte first, rounds, and takes a negative number as sint16', () => {
    expect(le16(350)).toEqual([0x5e, 0x01]);
    expect(le16(349.6)).toEqual([0x5e, 0x01]);
    expect(le16(-10)).toEqual([0xf6, 0xff]);
    expect(dataView(le16(-10)).getInt16(0, true)).toBe(-10);
  });
});
