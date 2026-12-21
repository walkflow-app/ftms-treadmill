// The treadmill as one object with a defined API (docs/LIBRARY.md): connect, start, stop, pause, a speed and an incline, the
// limits, and what the treadmill reports. It owns everything that drives the belt (the governor, the standstill detection,
// the belt phase, the order of start and stop), so that the app only draws and asks. The API: docs/API.md.
// No texts and no DOM: what it has to say is a Notice code, the app says it in its language.

import { cmdRequestControl, cmdSetInclination, cmdSetSpeed, hex, OP, parseTrainingStatus, type ControlPointResponse, type MachineEvent, type Range, type TreadmillData } from '../protocol/ftms.ts';
import { TreadmillError, type ConsoleBlock, type Notice } from '../protocol/notice.ts';
import { BeltPhaseTracker, MOVING_KMH, type BeltPhase } from '../safety/belt-phase.ts';
import { clampIncline, inclineSupport } from '../safety/incline.ts';
import {
  checkConsoleCommand, controlAvailability, DEFAULT_MAX_STEP, DEFAULT_SPEED_LIMIT, LIMIT_CONFIRM_ABOVE, LIMIT_MAX, LIMIT_MIN,
  MAX_STEP_MAX, MAX_STEP_MIN, snapshotConsoleBytes, SpeedGovernor, StandstillDetector,
} from '../safety/safety.ts';
import { TreadmillClient, type BleAdapter, type ConnectResult } from './ble.ts';
import { setupBelt } from './belt-commands.ts';
import { BeltState } from './belt-state.ts';
import { setupReports, type ReportedEnd } from './reports.ts';

export type { BeltPhase } from '../safety/belt-phase.ts';

/** Who asked for a speed: a running workout or route, or the person (buttons, keys, presets) */
export type CommandSource = 'program' | 'manual';

/** Why the belt ended: asked for by the app (stop, pause, a raw stop in the console), or by itself */
export type EndReason = 'stop' | 'pause' | 'console' | ReportedEnd;

/** The time the treadmill uses for its timings; pass a fake one in tests */
export interface Clock {
  /** Milliseconds, monotonic (performance.now() by default) */
  now(): number;
  /** Resolves after ms milliseconds */
  wait(ms: number): Promise<void>;
}

/** Options of createTreadmill */
export interface TreadmillOptions {
  /** The highest speed ever sent, km/h, LIMIT_MIN..LIMIT_MAX (default DEFAULT_SPEED_LIMIT); above LIMIT_CONFIRM_ABOVE only with limitConfirmed */
  speedLimit?: number;
  /** A person confirmed a limit above LIMIT_CONFIRM_ABOVE; belongs to the speedLimit it is given with (default false) */
  limitConfirmed?: boolean;
  /** km/h per command while ramping, MAX_STEP_MIN..MAX_STEP_MAX (default DEFAULT_MAX_STEP) */
  maxStep?: number;
  /** For tests: the time the treadmill uses (default real time) */
  clock?: Clock;
}

/** A snapshot of the treadmill (Treadmill.state) */
export interface TreadmillState {
  /** Connected to a treadmill */
  connected: boolean;
  /** What the belt does */
  belt: BeltPhase;
  /** Which buttons may be used now. Stop is there whenever the treadmill is connected. */
  controls: { start: boolean; pause: boolean; stop: boolean };
  /** When in doubt true */
  maybeRunning: boolean;
  /** The last speed the treadmill reported, km/h */
  lastMeasured: number | undefined;
  /** Where the ramp is going */
  target: number | null;
  /** The last speed sent, and when (clock time) */
  lastCommand: { kmh: number; at: number } | null;
  /** A ramp is under way */
  ramping: boolean;
  /** The limit in force, km/h */
  speedLimit: number;
  /** The limit above LIMIT_CONFIRM_ABOVE was confirmed */
  limitConfirmed: boolean;
  /** km/h per command while ramping */
  maxStep: number;
  /** What the treadmill reported (defaults before it did) */
  deviceRange: { min: number; max: number };
  /** The highest speed that is ever sent: the device maximum, capped by the limit */
  effectiveMax: number;
  /** The incline range the treadmill reported */
  inclineRange: Range | null;
  /** The treadmill gave control away, or refused a Stop or the request for control (result 5); the next Start or Stop asks for it again */
  controlLost: boolean;
  /** A Stop or Pause failed (from the first failed attempt on, until one gets through) or was refused on a belt that may run: the person has to stop the belt on the treadmill */
  stopFailed: boolean;
  /** What setProgramActive said */
  programActive: boolean;
}

/** The events of Treadmill.on and what each one carries */
export interface TreadmillEventMap {
  /** What the treadmill reports, about once a second */
  data: TreadmillData;
  /** Beats per minute from the Heart Rate service */
  heartRate: number;
  /** The treadmill reported a change (stopped, safety key, control lost, …) */
  machineStatus: { event: MachineEvent | null; hex: string };
  /** The treadmill's training status (e.g. 'Pre-Workout') */
  trainingStatus: { hex: string; status: number | null; text: string | null };
  /** Every answer of the treadmill to a command, also an OK (result 1) */
  controlResponse: ControlPointResponse;
  /** Something to tell the person or a log, as a code: turn it into words in your language */
  notice: Notice;
  /** Protocol lines (bytes sent, an answer that could not be read); not for people */
  log: string;
  /** The belt was stopped or stopped by itself: a running program ends. Once per run of the belt (a stop and the treadmill reporting it are one) */
  ended: { reason: EndReason };
  /** true: a Stop or Pause failed at an attempt (more may follow) or was refused on a belt that may run: the person has to stop the belt on the treadmill, without blocking the page; false: one went through */
  stopFailed: boolean;
  /** The belt phase may have changed because of a command or a report (it also changes with time: read state.belt) */
  phase: BeltPhase;
  /** Target, last command or ramp changed */
  target: undefined;
  /** The connection is gone; wasRunning: the belt may still be moving */
  disconnected: { wasRunning: boolean };
}

/** What Treadmill.sendRaw did */
export type RawResult =
  | { action: 'not-connected' }
  | { action: 'blocked'; reason: ConsoleBlock }
  | { action: 'needs-confirmation' }
  | { action: 'sent'; ok: boolean };

type Listener<E extends keyof TreadmillEventMap> = (e: TreadmillEventMap[E]) => void;

/**
 * One treadmill: the connection, what is known about the belt, and everything that drives it. Made by createTreadmill.
 * No method throws once connected (only connect can); a command that fails returns false or null and sends a notice.
 * Speeds in km/h, incline in percent. Every part with an example: docs/API.md.
 */
export interface Treadmill {
  /**
   * Asks the adapter for a device (Web Bluetooth: the browser's picker, so call it from a click), connects, reads what the
   * treadmill can do and asks for control. Again while connected: the same result.
   * @throws the adapter's error when no device was chosen or it has no FTMS service; a TreadmillError `superseded` when a newer connect() took over meanwhile, `not-connected` when disconnect() was called or the connection was lost before it was ready
   */
  connect(adapter: BleAdapter): Promise<ConnectResult>;
  /** Ends the connection; disconnected follows. While connect() is still under way it gives that up (connect() rejects). Does not stop the belt: stop first if it may be running. */
  disconnect(): void;
  /**
   * Asks for control, sets the lowest speed, sends Start, then ramps up to the last speed asked for. No Start is sent if the
   * lowest speed was not set or refused (start-speed-failed), and nothing at all on a belt measured moving (start-belt-moving).
   * @returns false if a command failed, nothing was sent for one of those reasons, a Stop or Pause came in meanwhile, or one is still being sent (nothing is sent then)
   */
  start(): Promise<boolean>;
  /**
   * Stops the belt: ends the ramp and a running program (ended), sends Stop ahead of everything queued, and again up to
   * STOP_ATTEMPTS times. Always allowed while connected.
   * @returns false if no attempt got through; state.stopFailed is true from the first failed attempt on, and the person has to stop the belt on the treadmill
   */
  stop(): Promise<boolean>;
  /** Like stop, with Pause (the treadmill keeps distance and time); start resumes at the speed before. */
  pause(): Promise<boolean>;
  /**
   * The speed to go to. Reached in steps of at most maxStep, one every RAMP_INTERVAL_MS, only while the belt moves; held
   * until it does. Never above state.effectiveMax.
   * @param options.source 'program' for a workout or route (watched for a belt that stands still), 'manual' (default) for the person
   * @returns the target it ramps to, or null if not connected or no speed is allowed
   */
  setSpeed(kmh: number, options?: { source?: CommandSource }): number | null;
  /** setSpeed relative to the current target (or the speed last sent), for + and − buttons. */
  changeSpeed(deltaKmh: number, options?: { source?: CommandSource }): number | null;
  /**
   * Sets the incline, clamped to the treadmill's range and rounded to 0.1 %.
   * @returns false if the treadmill cannot set an incline, pct is not a finite number or the command failed (never throws)
   */
  setIncline(pct: number): Promise<boolean>;
  /**
   * Changes the limit or the ramp step. Lowering takes effect at once. A limit above LIMIT_CONFIRM_ABOVE needs
   * limitConfirmed: true in the same call, otherwise LIMIT_CONFIRM_ABOVE is used and limit-unconfirmed is sent.
   */
  setLimits(limits: { speedLimit?: number; limitConfirmed?: boolean; maxStep?: number }): void;
  /**
   * A workout or route of yours runs: Start stays locked meanwhile. false ends the standstill watch. End the program on
   * ended; true starts a new run, so the program always hears about its end.
   */
  setProgramActive(active: boolean): void;
  /**
   * Sends Control Point bytes as they are (an experiment console), after checking them against the limit, the step and
   * the interval. A raw Start needs confirmed: true.
   */
  sendRaw(bytes: number[], options?: { confirmed?: boolean }): Promise<RawResult>;
  /** A fresh snapshot each time it is read: read it when you draw. */
  readonly state: TreadmillState;
  /**
   * Listens to an event. A listener that throws (or rejects) is reported a moment later and never gets in the way of a Stop.
   * @returns the function that removes the listener
   */
  on<E extends keyof TreadmillEventMap>(event: E, listener: (payload: TreadmillEventMap[E]) => void): () => void;
}

/** How long Start waits for the treadmill's answer to the start speed; one that gives none is let through */
const SPEED_ANSWER_MS = 1000;
/** How long a write that got no answer is remembered: a slow answer to it is still its own, not the next write's */
const SPEED_WRITE_MEMORY_MS = 10_000;
/** Control Point result code "Success" */
const RESULT_OK = 1;

/** Before the treadmill says otherwise */
const DEFAULT_DEVICE_RANGE = { min: 1.0, max: 12.0 };

const realClock: Clock = {
  now: () => performance.now(),
  wait: ms => new Promise(resolve => setTimeout(resolve, ms)),
};

/**
 * A listener that failed, a moment later. In a browser it is an uncaught error of the page (reportError). Node has no
 * reportError and would end the process on an uncaught error, with the belt running: there it goes to the console.
 */
function reportListenerError(e: unknown) {
  queueMicrotask(() => {
    // oxlint-disable-next-line typescript/no-unnecessary-condition -- missing at runtime in Node
    if (typeof reportError === 'function') reportError(e);
    // oxlint-disable-next-line no-console -- the only place left to report it in Node
    else console.error(e);
  });
}

/** Makes a treadmill. It is not connected yet: give it an adapter with connect. Keeps its limits across connections. */
export function createTreadmill(opts: TreadmillOptions = {}): Treadmill {
  const clock = opts.clock ?? realClock;
  const now = () => clock.now();
  const session = new BeltState();
  const tracker = new BeltPhaseTracker();
  const standstill = new StandstillDetector();
  const listeners = new Map<keyof TreadmillEventMap, Set<Listener<keyof TreadmillEventMap>>>();
  let deviceRange = { ...DEFAULT_DEVICE_RANGE };
  let info: ConnectResult | null = null;
  let speedLimit = DEFAULT_SPEED_LIMIT;
  let limitConfirmed = false;
  let stopFailed = false;
  let programActive = false;
  /** The last speed asked for; a stop forgets the target, the next Start ramps up to this again (what the app still shows) */
  let wanted: number | null = null;
  /**
   * The current run of the belt has been told to have ended. One end is told once: a stop and then the treadmill reporting
   * that stop is one ended, not two. A new run opens it again: a start (by the app, raw or on the treadmill), the belt
   * measured moving after it stood, a program that begins, a new connection. When in doubt it opens: an end told twice is
   * harmless, an end not told would leave a program running.
   */
  let runEnded = false;
  const newRun = () => { runEnded = false; };
  function ended(reason: EndReason) {
    if (runEnded) return;
    runEnded = true;
    emit('ended', { reason });
  }

  /** A listener is the app's display: whatever it does, it never gets in the way of the control path */
  function emit<E extends keyof TreadmillEventMap>(event: E, payload: TreadmillEventMap[E]) {
    for (const cb of listeners.get(event) ?? []) {
      try {
        const result: unknown = (cb as Listener<E>)(payload);
        if (result instanceof Promise) result.catch(reportListenerError); // an async listener
      } catch (e) { reportListenerError(e); }
    }
  }

  const notice = (n: Notice) => emit('notice', n);

  const governor = new SpeedGovernor({
    // A ramp step ended while it waited in the queue is not written (a stop reported by the treadmill, #28 F)
    send: (kmh, current) => { noteGovernorSpeedWrite(); return session.send(cmdSetSpeed(kmh), current ? { stale: () => !current() } : {}); },
    now,
    notice,
    onChange: () => {
      if (governor.target !== null) wanted = governor.target;
      emit('target', undefined);
    },
  });
  governor.maxStep = DEFAULT_MAX_STEP;

  const phase = {
    startRequested(at: number) { tracker.startRequested(at); emit('phase', tracker.phase(at)); },
    stopRequested(at: number) { tracker.stopRequested(at); emit('phase', tracker.phase(at)); },
    speed(kmh: number, at: number) {
      tracker.speed(kmh, at);
      // Moving while no stop is under way: the belt was started again (perhaps on the treadmill, without telling)
      if (kmh >= MOVING_KMH && tracker.phase(at) === 'running') newRun();
    },
  };

  function setStopFailed(failed: boolean) {
    stopFailed = failed;
    emit('stopFailed', failed);
  }

  /**
   * The Set Speed commands written and not yet answered, oldest first. The treadmill answers in the order it got them, so the
   * first answer belongs to the first entry: one is handed to the start speed only if it is the answer to that write. An answer
   * with no entry (a late one to an earlier start, one before the write) and the answer to a raw Set Speed are not. An entry that
   * waited longer than SPEED_ANSWER_MS stays as a tombstone (nobody waits for it any more, but a late answer is consumed by it and
   * not handed to a later write) and is forgotten after SPEED_WRITE_MEMORY_MS (a treadmill that never answers must not shift the
   * answers that follow for ever).
   */
  const pendingSpeedWrites: { at: number; owner: SpeedAnswerListener | null }[] = [];
  interface SpeedAnswerListener { armed: boolean; answered(result: number): void }
  /** Who waits for the treadmill's answer to the start speed, and has not seen its write yet */
  const speedListeners = new Set<SpeedAnswerListener>();
  function notePendingSpeedWrite(owner: SpeedAnswerListener | null) {
    const t = now();
    while (pendingSpeedWrites.length > 0 && t - pendingSpeedWrites[0]!.at > SPEED_WRITE_MEMORY_MS) pendingSpeedWrites.shift();
    pendingSpeedWrites.push({ at: t, owner });
  }
  /** The governor writes the start speed (and ramp steps) here: the first write after a listener was set up is the one it waits for */
  function noteGovernorSpeedWrite() {
    const owner = [...speedListeners].find(l => !l.armed) ?? null;
    if (owner) owner.armed = true;
    notePendingSpeedWrite(owner);
  }
  function speedAnswerReceived(result: number) {
    const t = now();
    while (pendingSpeedWrites.length > 0 && t - pendingSpeedWrites[0]!.at > SPEED_WRITE_MEMORY_MS) pendingSpeedWrites.shift();
    const entry = pendingSpeedWrites.shift();
    // A refusal is never matched: whoever waits for the start speed and has written it takes any refusal as its own (fails
    // closed: a ghost entry of a write that never went out, or a late order, cannot let a refused start speed through). Only a
    // success has to be the answer to that very write.
    if (result === RESULT_OK) entry?.owner?.answered(result);
    else for (const l of speedListeners) if (l.armed) l.answered(result);
  }
  function expectSpeedAnswer() {
    let answered!: (result: number | null) => void;
    const got = new Promise<number | null>(resolve => { answered = resolve; });
    const listener: SpeedAnswerListener = { armed: false, answered: result => { answered(result); } };
    speedListeners.add(listener);
    return {
      wait: async () => {
        // No Set Speed was written (nothing to answer): no wait for nothing
        if (!listener.armed) { speedListeners.delete(listener); return null; }
        const result = await Promise.race([got, clock.wait(SPEED_ANSWER_MS).then(() => null)]);
        speedListeners.delete(listener);
        return result;
      },
      drop: () => { speedListeners.delete(listener); },
    };
  }

  const belt = setupBelt({
    session, phase, governor, standstill, now,
    wanted: () => wanted,
    ended,
    notice,
    wait: ms => clock.wait(ms),
    stopFailed: setStopFailed,
    expectSpeedAnswer,
  });

  const reports = setupReports({
    session, phase, governor, standstill, now,
    programActive: () => programActive,
    ended,
    stopFailed: setStopFailed,
    notice,
    data: d => emit('data', d),
    machineStatus: s => {
      if (s.event?.kind === 'started') newRun();
      emit('machineStatus', s);
    },
    controlResponse: r => {
      emit('controlResponse', r);
      if (r.requestOp === OP.SET_SPEED) speedAnswerReceived(r.result);
    },
  });

  const effectiveMax = () => Math.min(deviceRange.max, speedLimit);

  /** The governor follows the device range and the limit; a target above a lowered limit comes down */
  function applyRange() {
    const before = governor.target;
    governor.setRange({ min: deviceRange.min, max: effectiveMax() });
    if (session.connected() && governor.target !== before && governor.target !== null) notice({ code: 'limit-lowered', kmh: governor.target });
  }

  /** A limit above LIMIT_CONFIRM_ABOVE only with a confirmation; nonsense is the default limit (setLimits never passes it) */
  function takeLimit(requested: number, confirmed: boolean) {
    let v = Number.isFinite(requested) ? Math.min(LIMIT_MAX, Math.max(LIMIT_MIN, requested)) : DEFAULT_SPEED_LIMIT;
    if (v > LIMIT_CONFIRM_ABOVE && !confirmed) {
      notice({ code: 'limit-unconfirmed', requested: v, applied: LIMIT_CONFIRM_ABOVE });
      v = LIMIT_CONFIRM_ABOVE;
      confirmed = false;
    }
    speedLimit = v;
    limitConfirmed = confirmed && v > LIMIT_CONFIRM_ABOVE;
  }

  function takeMaxStep(v: number) {
    if (Number.isFinite(v)) governor.maxStep = Math.min(MAX_STEP_MAX, Math.max(MAX_STEP_MIN, v));
  }

  takeLimit(opts.speedLimit ?? DEFAULT_SPEED_LIMIT, opts.limitConfirmed ?? false);
  if (opts.maxStep !== undefined) takeMaxStep(opts.maxStep);
  applyRange();

  function onDisconnected() {
    const wasRunning = session.maybeRunning();
    governor.reset();
    // A new connection (perhaps to another treadmill) does not ramp to the speed of this one
    wanted = null;
    standstill.disarm();
    session.client = null;
    session.forgetBelt();
    tracker.setConnected(false);
    stopFailed = false;
    emit('disconnected', { wasRunning });
  }

  async function connect(adapter: BleAdapter): Promise<ConnectResult> {
    if (session.connected() && info) return info;
    // Only the newest attempt owns the session: an older one that fails or succeeds late must not touch it
    const current = () => session.client === client;
    const client: TreadmillClient = new TreadmillClient(adapter, {
      log: m => emit('log', m),
      notice,
      // What a superseded attempt hears is not about the session any more (an answer would be handled twice)
      data: d => { if (current()) reports.data(d); },
      heartRate: bpm => { if (current()) emit('heartRate', bpm); },
      machineStatus: dv => { if (current()) reports.machineStatus(dv); },
      trainingStatus: dv => {
        if (!current()) return;
        const s = parseTrainingStatus(dv);
        emit('trainingStatus', { hex: hex(dv), status: s?.status ?? null, text: s?.text ?? null });
        reports.trainingStatus(dv);
      },
      controlResponse: r => { if (current()) reports.controlResponse(r); },
      disconnected: () => { if (current()) onDisconnected(); },
    });
    // Not once the connection is ready, and not while another one is still being made: a Stop may have failed on it
    if (!session.connected()) stopFailed = false;
    session.begin(client);
    deviceRange = { ...DEFAULT_DEVICE_RANGE };
    info = null;
    let result: ConnectResult;
    try {
      result = await client.connect();
    } catch (e) {
      if (current() && !session.connected()) session.client = null;
      throw e;
    }
    if (!current()) {
      // Another connect() took over while this one was being made: it keeps the session, this device is let go
      client.disconnect();
      throw new TreadmillError('superseded');
    }
    if (result.speedRange) deviceRange = { min: result.speedRange.min, max: result.speedRange.max };
    info = result;
    governor.reset();
    applyRange();
    tracker.setConnected(true);
    newRun();
    emit('phase', tracker.phase(now()));
    await client.send(cmdRequestControl());
    if (!client.connected) throw new TreadmillError('not-connected');
    return result;
  }

  function setSpeed(kmh: number, o: { source?: CommandSource } = {}): number | null {
    if (!session.connected() || !Number.isFinite(kmh)) return null;
    const target = governor.request(kmh);
    // In 0.x only a program watches for a belt that stands still (docs/LIBRARY.md, Standstill)
    if (o.source === 'program') standstill.arm();
    return target;
  }

  async function sendRaw(given: number[], o: { confirmed?: boolean } = {}): Promise<RawResult> {
    const c = session.client;
    if (!c) return { action: 'not-connected' };
    // One copy, read once: what is checked, decoded and sent below is this list, not the caller's (which could change)
    const bytes = snapshotConsoleBytes(given);
    const check = checkConsoleCommand(bytes, {
      maxKmh: effectiveMax(),
      maxStep: governor.maxStep,
      baseKmh: governor.base(),
      msSinceLastSpeedCommand: governor.msSinceLastCommand(),
    });
    if (check.action === 'block') return { action: 'blocked', reason: check.reason };
    const data = new Uint8Array(bytes);
    if (check.action === 'confirm-start') {
      if (!o.confirmed) return { action: 'needs-confirmation' };
      // Like start(): the wait after a stop (the belt may still coast down) ends only once the Start went out (#25)
      governor.reset(governor.afterStop);
      newRun();
      const mine = belt.epoch();
      // reset(true) raises this counter; it is read after the reset above, so only a stop during the write changes it
      const stops = governor.stops;
      const ok = await c.send(data);
      // A stop or pause that came in while the Start was on its way (sent, or reported by the treadmill: stopped, paused,
      // safety key) keeps the wait, and the belt is not counted as started: it coasts down (#25)
      if (ok && belt.epoch() === mine && governor.stops === stops) {
        session.beltStarted = true;
        governor.newRun();
      }
      return { action: 'sent', ok };
    }
    if (bytes[0] === OP.STOP_PAUSE && (bytes[1] === 0x01 || bytes[1] === 0x02)) {
      // The same path as stop() and pause(): ends a Start on its way, asks for control, is sent again, warns if it fails
      const ok = await (bytes[1] === 0x01 ? belt.stop('console') : belt.pause('console'));
      return { action: 'sent', ok };
    }
    if (check.setSpeed !== undefined) governor.noteExternalCommand(check.setSpeed);
    if (bytes[0] === OP.SET_SPEED) notePendingSpeedWrite(null);
    return { action: 'sent', ok: await c.send(data) };
  }

  return {
    connect,
    disconnect() { session.client?.disconnect(); },
    start() {
      newRun();
      return belt.start();
    },
    stop: () => belt.stop(),
    pause: () => belt.pause(),
    setSpeed,
    changeSpeed(deltaKmh: number, o: { source?: CommandSource } = {}) {
      return setSpeed((governor.target ?? governor.base()) + deltaKmh, o);
    },
    setIncline(pct: number): Promise<boolean> {
      const range = info?.inclRange;
      if (!inclineSupport(info?.features, range).settable) return Promise.resolve(false);
      const p = clampIncline(pct, range);
      return Number.isNaN(p) ? Promise.resolve(false) : session.send(cmdSetInclination(p));
    },
    setLimits(l: { speedLimit?: number; limitConfirmed?: boolean; maxStep?: number }) {
      // Nonsense keeps the limit in force (only a treadmill made with nonsense gets the default)
      if (l.speedLimit !== undefined && Number.isFinite(l.speedLimit)) takeLimit(l.speedLimit, l.limitConfirmed ?? false);
      if (l.maxStep !== undefined) takeMaxStep(l.maxStep);
      applyRange();
    },
    setProgramActive(active: boolean) {
      if (active && !programActive) newRun();
      programActive = active;
      if (!active) standstill.disarm();
    },
    sendRaw,
    get state(): TreadmillState {
      const t = now();
      const beltPhase = tracker.phase(t);
      return {
        connected: session.connected(),
        belt: beltPhase,
        controls: controlAvailability({
          connected: session.connected(),
          measuredKmh: session.lastMeasured,
          measuredAgeMs: t - session.lastMeasuredAt,
          startedByApp: session.beltStarted,
          startingNow: beltPhase === 'starting',
          programActive,
        }),
        maybeRunning: session.maybeRunning(),
        lastMeasured: session.lastMeasured,
        target: governor.target,
        lastCommand: governor.lastCommand,
        ramping: governor.ramping,
        speedLimit,
        limitConfirmed,
        maxStep: governor.maxStep,
        deviceRange: { ...deviceRange },
        effectiveMax: effectiveMax(),
        inclineRange: info?.inclRange ?? null,
        controlLost: session.controlLost,
        stopFailed,
        programActive,
      };
    },
    on<E extends keyof TreadmillEventMap>(event: E, cb: Listener<E>): () => void {
      let set = listeners.get(event);
      if (!set) listeners.set(event, set = new Set());
      set.add(cb as Listener<keyof TreadmillEventMap>);
      return () => { set.delete(cb as Listener<keyof TreadmillEventMap>); };
    },
  };
}
