// Numbers of the protocol that more than one part of the library needs. Internal: what the entry point ftms-treadmill/protocol
// offers is in ftms.ts.

/** Result codes of a Control Point answer */
export const RESULT = {
  OK: 0x01,
  NOT_SUPPORTED: 0x02,
  INVALID_PARAMETER: 0x03,
  CONTROL_NOT_PERMITTED: 0x05,
} as const;

/** Training Status values the library reads or the simulator sends (all names: parseTrainingStatus) */
export const TRAINING = {
  IDLE: 0x01,
  MANUAL_MODE: 0x0d,
  /** The treadmill's start countdown */
  PRE_WORKOUT: 0x0e,
  POST_WORKOUT: 0x0f,
} as const;

/** Set Target Heart Rate: the library never sends it, and the console must not (the treadmill would choose the speed itself) */
export const OP_SET_TARGET_HEART_RATE = 0x06;

/** A number as uint16 (or sint16), low byte first */
export function le16(v: number): [low: number, high: number] {
  const x = Math.round(v) & 0xffff;
  return [x & 0xff, x >> 8];
}
