// Simulated FTMS treadmill for demo mode and tests. Implements BleAdapter/BleDevice at GATT level
// and speaks real FTMS bytes, so parser, client and queue run exactly as with hardware.
// By default the behaviour is plausible, not measured; SPAD500 adds what was measured on a real walking pad. In both, the
// simulated belt keeps running when the connection drops (the dangerous assumption from the project brief, not measured).

import type { BleAdapter, BleAvailability, BleDevice, Uuid } from './ble.ts';
import { le16, RESULT, TRAINING } from '../protocol/codes.ts';
import { buildTreadmillData, CH, dataView, decodeSetSpeed, DEVINFO_CH, DEVINFO_SERVICE, FTMS_SERVICE, HR_SERVICE, OP } from '../protocol/ftms.ts';

export interface SimOptions {
  name: string;
  /** km/h */
  speedRange: [min: number, max: number, step: number];
  /** % */
  inclRange: [min: number, max: number, step: number];
  /** false: a treadmill that cannot be set to an incline and reports none */
  incline: boolean;
  heartRate: boolean;
  countdownMs: number;
  /** Belt acceleration in km/h per second */
  accel: number;
  tickMs: number;
  notifyMs: number;
  connectDelayMs: number;
  writeDelayMs: number;
  version: string;
  /** How fast the belt slows down after a Stop or Pause, km/h per second; without it twice `accel` */
  stopDecel?: number;
  /** Machine Status "stopped" / "paused" comes only once the belt stands */
  reportsStopWhenStanding: boolean;
  /** Training Status Post-Workout (0f) at once on a Stop or Pause, in place of Idle */
  postWorkoutOnStop: boolean;
  /** A Pause, and a Stop during the countdown, are reported this many ms after the command as Machine Status, then Idle,
   * without Post-Workout and without waiting for the belt to stand. Without it they are reported like a Stop. A Stop of a
   * moving belt is not changed by it */
  pauseReportMs?: number;
  /** Set Speed during the start countdown is answered OK and does nothing */
  ignoresSpeedInCountdown: boolean;
  /** The lowest speed is reported during the countdown, the first reading of it before the countdown's Training Status. This
   * is the suspected cause of a fault seen on a sPad 500, not seen in a log */
  reportsSpeedInCountdown: boolean;
  /** Start runs up to the last Set Speed by itself, also one of an earlier run or one set while standing */
  remembersSpeed: boolean;
  /** A new target speed is told as Machine Status 05 */
  reportsTarget: boolean;
  /** Set Inclination while the belt does not run is answered OK and does nothing */
  inclineOnlyWhileRunning: boolean;
}

const DEFAULTS: SimOptions = {
  name: 'Walkflow Simulator',
  speedRange: [1, 8, 0.1],
  inclRange: [0, 10, 1],
  incline: true,
  heartRate: false,
  countdownMs: 3000,
  accel: 1,
  tickMs: 100,
  notifyMs: 1000,
  connectDelayMs: 300,
  writeDelayMs: 20,
  version: 'dev',
  reportsStopWhenStanding: false,
  postWorkoutOnStop: false,
  ignoresSpeedInCountdown: false,
  reportsSpeedInCountdown: false,
  remembersSpeed: false,
  reportsTarget: true,
  inclineOnlyWhileRunning: false,
};

/**
 * A Sportstech sPad 500, from what was measured and, where marked, suspected (walkflow's HARDWARE-TESTS.md, *What we know*): `new SimulatorAdapter(SPAD500)`.
 * The stop report took about 5 s from 2 km/h and 11 s from 6 km/h on the real one: here the belt slows by 0.5 km/h per second
 * and reports when it stands. A Pause, and a Stop during the countdown, are reported within about a second, then Idle, without
 * Post-Workout (measured 2026-12-16, the Pause once, from 2 km/h; from higher speeds it is assumed). It has no safety key, so
 * do not pull one.
 */
export const SPAD500: Readonly<Partial<SimOptions>> = Object.freeze({
  inclRange: Object.freeze([0, 5, 1]) as SimOptions['inclRange'],
  countdownMs: 3000,
  stopDecel: 0.5,
  reportsStopWhenStanding: true,
  postWorkoutOnStop: true,
  pauseReportMs: 1000,
  ignoresSpeedInCountdown: true,
  reportsSpeedInCountdown: true,
  remembersSpeed: true,
  reportsTarget: false,
  inclineOnlyWhileRunning: true,
});

type BeltState = 'stopped' | 'countdown' | 'running' | 'paused';

/** The "physical" belt. Lives on across connections. */
export class SimulatedBelt {
  state: BeltState = 'stopped';
  /** actual speed */
  speed = 0;
  target = 0;
  incline = 0;
  dist = 0;
  elapsed = 0;
  kcal = 0;
  private countdownLeft = 0;
  private timer: ReturnType<typeof setInterval> | null = null;
  /** A stop still to be reported, once the belt stands */
  private unreportedStop: number[] | null = null;
  /** A Pause or a Stop of the countdown, still to be reported, with the time left in ms */
  private quickStop: { status: number[]; left: number } | null = null;
  /** called on state changes (Machine Status, Training Status); this and the two below are set by the adapter */
  onMachineStatus: ((bytes: number[]) => void) | null = null;
  onTrainingStatus: ((bytes: number[]) => void) | null = null;
  /** called when a reading is due out of turn */
  onTreadmillData: (() => void) | null = null;

  constructor(readonly opts: SimOptions) {}

  get moving() { return this.state !== 'stopped' || this.speed > 0; }

  start() {
    if (this.state === 'running' || this.state === 'countdown') return;
    if (this.state === 'stopped') {
      this.dist = 0; this.elapsed = 0; this.kcal = 0;
      if (!this.opts.remembersSpeed || this.target === 0) this.target = this.opts.speedRange[0];
    }
    this.state = 'countdown';
    // A belt that never stood reports no stop
    this.unreportedStop = null;
    this.quickStop = null;
    this.countdownLeft = this.opts.countdownMs;
    this.onMachineStatus?.([0x04]);
    if (this.opts.reportsSpeedInCountdown) {
      this.speed = this.opts.speedRange[0];
      this.onTreadmillData?.();
    }
    this.onTrainingStatus?.([0x00, TRAINING.PRE_WORKOUT]);
    this.ensureTimer();
  }

  stop(kind: 'stop' | 'pause' | 'safety-key') {
    if (this.state === 'stopped' && kind !== 'safety-key') return;
    const delay = this.opts.pauseReportMs;
    const quick = kind === 'pause' || (kind === 'stop' && this.state === 'countdown');
    this.state = kind === 'pause' ? 'paused' : 'stopped';
    if (quick && delay !== undefined) {
      this.unreportedStop = null;
      // A repeated Pause does not put off the report that is already waiting
      this.quickStop ??= { status: [0x02, kind === 'pause' ? 0x02 : 0x01], left: delay };
      this.ensureTimer();
      return;
    }
    this.quickStop = null;
    const hint = this.opts.postWorkoutOnStop && kind !== 'safety-key';
    // Post-Workout comes before the stop report, Idle after it
    if (hint) this.onTrainingStatus?.([0x00, TRAINING.POST_WORKOUT]);
    if (kind === 'safety-key') { this.speed = 0; this.unreportedStop = null; this.onMachineStatus?.([0x03]); }
    else {
      const status = [0x02, kind === 'pause' ? 0x02 : 0x01];
      if (this.opts.reportsStopWhenStanding) this.unreportedStop = status;
      else this.onMachineStatus?.(status);
    }
    if (!hint) this.onTrainingStatus?.([0x00, TRAINING.IDLE]);
    this.ensureTimer();
  }

  setTarget(kmh: number) {
    if (this.opts.ignoresSpeedInCountdown && this.state === 'countdown') return;
    this.target = kmh;
    if (this.opts.reportsTarget) this.onMachineStatus?.([0x05, ...le16(kmh * 100)]);
  }

  setIncline(pct: number) {
    if (this.opts.inclineOnlyWhileRunning && this.state !== 'running') return;
    this.incline = pct;
    this.onMachineStatus?.([0x06, ...le16(pct * 10)]);
  }

  private ensureTimer() {
    if (this.timer === null) this.timer = setInterval(() => this.step(this.opts.tickMs / 1000), this.opts.tickMs);
  }

  dispose() {
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
  }

  /** Physics, dt in seconds */
  step(dt: number) {
    if (this.state === 'countdown') {
      this.countdownLeft -= dt * 1000;
      if (this.countdownLeft <= 0) {
        this.state = 'running';
        this.onTrainingStatus?.([0x00, TRAINING.MANUAL_MODE]);
      }
    }
    const held = this.opts.reportsSpeedInCountdown ? this.opts.speedRange[0] : 0;
    const goal = this.state === 'running' ? this.target : this.state === 'countdown' ? held : 0;
    const slowing = this.state === 'stopped' || this.state === 'paused';
    const rate = this.state === 'running' ? this.opts.accel : (slowing ? this.opts.stopDecel : undefined) ?? this.opts.accel * 2;
    const maxDelta = rate * dt;
    const d = goal - this.speed;
    this.speed = Math.abs(d) <= maxDelta ? goal : this.speed + Math.sign(d) * maxDelta;
    if (this.speed < 0.01) this.speed = 0;
    const meters = (this.speed / 3.6) * dt;
    this.dist += meters;
    this.kcal += meters * 0.05; // rough estimate, demo only
    if (this.state === 'running') this.elapsed += dt;
    if (this.quickStop && (this.quickStop.left -= dt * 1000) <= 0) {
      const { status } = this.quickStop;
      this.quickStop = null;
      this.onMachineStatus?.(status);
      this.onTrainingStatus?.([0x00, TRAINING.IDLE]);
    }
    if (this.unreportedStop && this.speed === 0) {
      this.onMachineStatus?.(this.unreportedStop);
      this.unreportedStop = null;
    }
    if (this.state === 'stopped' && this.speed === 0 && !this.keepAlive && !this.quickStop) this.dispose();
  }

  /** While a device is connected, the physics keep running (for notifications). */
  keepAlive = false;
  touch() { this.ensureTimer(); }
}

class SimDevice implements BleDevice {
  connected = false;
  private subs = new Map<string, (dv: DataView) => void>();
  private notifyTimer: ReturnType<typeof setInterval> | null = null;
  private disconnectCb: (() => void) | null = null;
  private control = false;

  constructor(private readonly belt: SimulatedBelt, private readonly opts: SimOptions) {}

  get name() { return this.opts.name; }

  connect() {
    return new Promise<void>(resolve => setTimeout(() => {
      this.connected = true;
      this.control = false;
      this.belt.keepAlive = true;
      this.belt.touch();
      this.belt.onMachineStatus = b => this.notify(FTMS_SERVICE, CH.machineStatus, b);
      this.belt.onTrainingStatus = b => this.notify(FTMS_SERVICE, CH.trainingStatus, b);
      this.belt.onTreadmillData = () => this.sendData();
      this.notifyTimer = setInterval(() => this.sendData(), this.opts.notifyMs);
      resolve();
    }, this.opts.connectDelayMs));
  }

  disconnect() {
    if (!this.connected) return;
    this.connected = false;
    this.control = false;
    if (this.notifyTimer !== null) clearInterval(this.notifyTimer);
    this.notifyTimer = null;
    this.subs.clear();
    this.belt.onMachineStatus = null;
    this.belt.onTrainingStatus = null;
    this.belt.onTreadmillData = null;
    this.belt.keepAlive = false;
    this.belt.touch(); // the belt keeps running, and so do the physics
    const cb = this.disconnectCb;
    this.disconnectCb = null;
    cb?.();
  }

  onDisconnected(cb: () => void) { this.disconnectCb = cb; }

  async read(service: Uuid, characteristic: Uuid): Promise<DataView> {
    this.assertConnected();
    const { speedRange: [smin, smax, sstep], inclRange: [imin, imax, istep] } = this.opts;
    const text = (s: string) => new DataView(new TextEncoder().encode(s).buffer);
    if (service === DEVINFO_SERVICE) {
      if (characteristic === DEVINFO_CH.manufacturer) return text('Walkflow');
      if (characteristic === DEVINFO_CH.model) return text('Simulator');
      if (characteristic === DEVINFO_CH.firmware) return text(this.opts.version);
    }
    if (service === FTMS_SERVICE) {
      // Machine: Total Distance, Inclination, Expended Energy, Elapsed Time (+ Heart Rate)
      // Target: Speed, Inclination
      const machine = 0x0004 | (this.opts.incline ? 0x0008 : 0) | 0x0200 | 0x1000 | (this.opts.heartRate ? 0x0400 : 0);
      if (characteristic === CH.feature) return dataView([machine & 0xff, machine >> 8, 0, 0, this.opts.incline ? 0x03 : 0x01, 0, 0, 0]);
      if (characteristic === CH.speedRange) return dataView([...le16(smin * 100), ...le16(smax * 100), ...le16(sstep * 100)]);
      if (characteristic === CH.inclRange && this.opts.incline) return dataView([...le16(imin * 10), ...le16(imax * 10), ...le16(istep * 10)]);
    }
    throw new Error('Characteristic not found');
  }

  async subscribe(service: Uuid, characteristic: Uuid, cb: (dv: DataView) => void) {
    this.assertConnected();
    const ok = service === FTMS_SERVICE
      ? ([CH.control, CH.treadmillData, CH.machineStatus, CH.trainingStatus] as number[]).includes(characteristic)
      : service === HR_SERVICE && characteristic === CH.hr && this.opts.heartRate;
    if (!ok) throw new Error('Characteristic not found');
    this.subs.set(`${service}/${characteristic}`, cb);
  }

  async write(service: Uuid, characteristic: Uuid, data: Uint8Array) {
    this.assertConnected();
    if (service !== FTMS_SERVICE || characteristic !== CH.control) throw new Error('Characteristic not writable');
    await new Promise(r => setTimeout(r, this.opts.writeDelayMs));
    this.assertConnected();
    const bytes = [...data];
    const result = this.handleControl(bytes);
    setTimeout(() => this.notify(FTMS_SERVICE, CH.control, [OP.RESPONSE, bytes[0] ?? 0, result]), 10);
  }

  private handleControl(b: number[]): number {
    const op = b[0];
    if (op === OP.REQUEST_CONTROL) { this.control = true; return RESULT.OK; }
    if (!this.control) return RESULT.CONTROL_NOT_PERMITTED;
    const { speedRange: [smin, smax], inclRange: [imin, imax] } = this.opts;
    switch (op) {
      case OP.START: this.belt.start(); return RESULT.OK;
      case OP.STOP_PAUSE:
        if (b[1] === 0x01) { this.belt.stop('stop'); return RESULT.OK; }
        if (b[1] === 0x02) { this.belt.stop('pause'); return RESULT.OK; }
        return RESULT.INVALID_PARAMETER;
      case OP.SET_SPEED: {
        const kmh = decodeSetSpeed(b);
        if (b.length !== 3 || kmh === null) return RESULT.INVALID_PARAMETER;
        if (kmh < smin || kmh > smax) return RESULT.INVALID_PARAMETER;
        this.belt.setTarget(kmh);
        return RESULT.OK;
      }
      case OP.SET_INCL: {
        if (!this.opts.incline) return RESULT.NOT_SUPPORTED;
        if (b.length !== 3) return RESULT.INVALID_PARAMETER;
        const pct = dataView(b).getInt16(1, true) / 10;
        if (pct < imin || pct > imax) return RESULT.INVALID_PARAMETER;
        this.belt.setIncline(pct);
        return RESULT.OK;
      }
      default: return RESULT.NOT_SUPPORTED;
    }
  }

  private sendData() {
    const b = this.belt;
    this.notify(FTMS_SERVICE, CH.treadmillData, [...buildTreadmillData({
      speed: Math.round(b.speed * 100) / 100,
      dist: Math.floor(b.dist),
      incl: this.opts.incline ? b.incline : undefined,
      rampAngle: 0,
      kcal: Math.floor(b.kcal),
      time: Math.floor(b.elapsed),
    })]);
    if (this.opts.heartRate) this.notify(HR_SERVICE, CH.hr, [0x00, b.speed > 0 ? Math.round(70 + b.speed * 8) : 0]);
  }

  private notify(service: Uuid, characteristic: Uuid, bytes: number[]) {
    if (!this.connected) return;
    this.subs.get(`${service}/${characteristic}`)?.(dataView(bytes));
  }

  private assertConnected() {
    if (!this.connected) throw new Error('GATT server is disconnected');
  }
}

export class SimulatorAdapter implements BleAdapter {
  readonly kind = 'simulator';
  readonly opts: SimOptions;
  readonly belt: SimulatedBelt;
  private device: SimDevice | null = null;

  constructor(opts: Partial<SimOptions> = {}) {
    this.opts = { ...DEFAULTS, ...opts };
    this.belt = new SimulatedBelt(this.opts);
  }

  async availability(): Promise<BleAvailability> { return { ok: true }; }

  async requestDevice(): Promise<BleDevice> {
    this.device = new SimDevice(this.belt, this.opts);
    return this.device;
  }

  /** Connection loss "from outside" (radio gap, treadmill out of range). The belt keeps running. */
  simulateConnectionLoss() { this.device?.disconnect(); }

  /** Safety key pulled: the belt stops immediately. */
  pullSafetyKey() { this.belt.stop('safety-key'); }

  dispose() {
    this.device?.disconnect();
    this.belt.dispose();
  }
}
