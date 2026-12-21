import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildTreadmillData, dataView, hex } from '../protocol/ftms.ts';
import type { Notice } from '../protocol/notice.ts';
import { DEFAULT_SPEED_LIMIT } from '../safety/safety.ts';
import type { BleAdapter, BleDevice, Uuid } from './ble.ts';
import { createTreadmill, type TreadmillOptions } from './treadmill.ts';

/** A treadmill with Control Point, Treadmill Data, Machine Status, speed range 1–8 km/h and incline 0–10 % */
class FakeTreadmill implements BleDevice {
  name = 'FAKE';
  connected = false;
  writes: string[] = [];
  subs = new Map<string, (dv: DataView) => void>();
  writeImpl: (data: Uint8Array) => Promise<void> = async () => {};
  private disconnectCb: (() => void) | null = null;
  readonly readable = new Map<string, number[]>([
    // Features: machine = Inclination (bit 3); target = Speed (bit 0), Inclination (bit 1)
    ['1826/2acc', [0x08, 0, 0, 0, 0x03, 0, 0, 0]],
    ['1826/2ad4', [100, 0, 0x20, 0x03, 10, 0]],
    ['1826/2ad5', [0, 0, 100, 0, 10, 0]],
  ]);

  async connect() { this.connected = true; }
  disconnect() { this.connected = false; const cb = this.disconnectCb; this.disconnectCb = null; cb?.(); }
  onDisconnected(cb: () => void) { this.disconnectCb = cb; }
  async read(s: Uuid, c: Uuid) {
    const v = this.readable.get(`${s.toString(16)}/${c.toString(16)}`);
    if (!v) throw new Error('not there');
    return dataView(v);
  }
  async subscribe(s: Uuid, c: Uuid, cb: (dv: DataView) => void) {
    const key = `${s.toString(16)}/${c.toString(16)}`;
    if (!['1826/2ad9', '1826/2acd', '1826/2ada', '1826/2ad3'].includes(key)) throw new Error('not there');
    this.subs.set(key, cb);
  }
  async write(_s: Uuid, _c: Uuid, data: Uint8Array) {
    await this.writeImpl(data);
    this.writes.push(hex(data));
  }
  /** The treadmill reports its speed */
  speed(kmh: number) { this.subs.get('1826/2acd')!(dataView(buildTreadmillData({ speed: kmh }))); }
  machineStatus(...bytes: number[]) { this.subs.get('1826/2ada')!(dataView(bytes)); }
  /** The treadmill reports its training status (flags 01 + status byte, as the sPad 500 sends it) */
  trainingStatus(status: number) { this.subs.get('1826/2ad3')!(dataView([0x01, status])); }
  /** The treadmill answers a command */
  answer(op: number, result: number) { this.subs.get('1826/2ad9')!(dataView([0x80, op, result])); }
}

let clock = 0;
async function rig(opts: TreadmillOptions = {}) {
  const dev = new FakeTreadmill();
  const adapter: BleAdapter = { kind: 'fake', availability: async () => ({ ok: true }), requestDevice: async () => dev };
  clock = 0;
  const tm = createTreadmill({ clock: { now: () => clock, wait: async () => {} }, ...opts });
  const notices: Notice[] = [];
  tm.on('notice', n => notices.push(n));
  const info = await tm.connect(adapter);
  dev.writes = [];
  return { tm, dev, adapter, notices, info };
}

describe('connecting', () => {
  it('reads the treadmill, asks for control and takes over its speed range', async () => {
    const dev = new FakeTreadmill();
    const tm = createTreadmill();
    const info = await tm.connect({ kind: 'fake', availability: async () => ({ ok: true }), requestDevice: async () => dev });
    expect(info.speedRange).toEqual({ min: 1, max: 8, step: 0.1 });
    expect(dev.writes).toEqual(['00']);
    expect(tm.state.connected).toBe(true);
    expect(tm.state.deviceRange).toEqual({ min: 1, max: 8 });
    expect(tm.state.effectiveMax).toBe(DEFAULT_SPEED_LIMIT);
  });

  it('a lost connection says whether the belt may have been running, and forgets the belt', async () => {
    const { tm, dev } = await rig();
    const lost = vi.fn();
    tm.on('disconnected', lost);
    dev.speed(3);
    dev.disconnect();
    expect(lost).toHaveBeenCalledWith({ wasRunning: true });
    expect(tm.state.connected).toBe(false);
    expect(tm.state.maybeRunning).toBe(false);
    expect(tm.state.controls).toEqual({ start: false, pause: false, stop: false });
  });
});

describe('connect() called twice (#27 C)', () => {
  /** A device whose connect() hangs until it is let go, then succeeds or fails */
  function slowAdapter(dev: FakeTreadmill) {
    let go!: (ok: boolean) => void;
    const gate = new Promise<boolean>(r => { go = r; });
    dev.connect = async () => { if (!(await gate)) throw new Error('gone'); dev.connected = true; };
    const adapter: BleAdapter = { kind: 'slow', availability: async () => ({ ok: true }), requestDevice: async () => dev };
    return { adapter, go };
  }
  const fastAdapter = (dev: FakeTreadmill): BleAdapter => ({ kind: 'fast', availability: async () => ({ ok: true }), requestDevice: async () => dev });

  it('the first attempt failing late does not take the connection of the second', async () => {
    const tm = createTreadmill({ clock: { now: () => 0, wait: async () => {} } });
    const slow = slowAdapter(new FakeTreadmill());
    const first = tm.connect(slow.adapter).catch(() => 'failed');
    const dev = new FakeTreadmill();
    await tm.connect(fastAdapter(dev));
    slow.go(false);
    expect(await first).toBe('failed');
    expect(tm.state.connected).toBe(true);
    dev.writes = [];
    expect(await tm.stop()).toBe(true);
    expect(dev.writes).toEqual(['08 01']);
  });

  it('the first attempt succeeding late does not change what the second one found out', async () => {
    const tm = createTreadmill({ clock: { now: () => 0, wait: async () => {} } });
    const slowDev = new FakeTreadmill();
    slowDev.readable.set('1826/2ad4', [100, 0, 0xe8, 0x03, 10, 0]);
    const slow = slowAdapter(slowDev);
    const first = tm.connect(slow.adapter).catch(() => 'superseded');
    const dev = new FakeTreadmill();
    await tm.connect(fastAdapter(dev));
    slow.go(true);
    await first;
    expect(tm.state.connected).toBe(true);
    expect(tm.state.deviceRange).toEqual({ min: 1, max: 8 });
    expect(slowDev.connected).toBe(false);
  });
});

describe('a connection that ends while it is being made', () => {
  const adapterOf = (dev: FakeTreadmill, picker: Promise<void> = Promise.resolve()): BleAdapter =>
    ({ kind: 'fake', availability: async () => ({ ok: true }), requestDevice: async () => { await picker; return dev; } });
  const gate = () => { let open!: () => void; const passed = new Promise<void>(r => { open = r; }); return { passed, open }; };
  const make = () => createTreadmill({ clock: { now: () => 0, wait: async () => {} } });
  const failure = (p: Promise<unknown>) => p.then(() => 'connected', (e: unknown) => e);

  it('disconnect() while the device connects: connect() rejects with not-connected and nothing stays connected', async () => {
    const dev = new FakeTreadmill();
    const { passed, open } = gate();
    dev.connect = async () => { await passed; dev.connected = true; };
    const tm = make();
    const connecting = failure(tm.connect(adapterOf(dev)));
    await new Promise(r => setTimeout(r));
    tm.disconnect();
    open();
    expect(await connecting).toMatchObject({ code: 'not-connected' });
    expect(tm.state.connected).toBe(false);
    expect(dev.connected).toBe(false);
    expect(dev.writes).toEqual([]);
  });

  it('disconnect() that makes the device give up its connection attempt: the same code, not the error of the adapter', async () => {
    const dev = new FakeTreadmill();
    let abort!: (e: Error) => void;
    dev.connect = () => new Promise((_, reject) => { abort = reject; });
    dev.disconnect = () => abort(new Error('AbortError'));
    const tm = make();
    const connecting = failure(tm.connect(adapterOf(dev)));
    await new Promise(r => setTimeout(r));
    tm.disconnect();
    expect(await connecting).toMatchObject({ code: 'not-connected' });
  });

  it('disconnect() while the device is being chosen: it is not connected to afterwards', async () => {
    const dev = new FakeTreadmill();
    const connect = vi.spyOn(dev, 'connect');
    const { passed, open } = gate();
    const tm = make();
    const connecting = failure(tm.connect(adapterOf(dev, passed)));
    tm.disconnect();
    open();
    expect(await connecting).toMatchObject({ code: 'not-connected' });
    expect(connect).not.toHaveBeenCalled();
  });

  it('after that, connect() works again', async () => {
    const tm = make();
    const { passed, open } = gate();
    const first = failure(tm.connect(adapterOf(new FakeTreadmill(), passed)));
    tm.disconnect();
    open();
    await first;
    await tm.connect(adapterOf(new FakeTreadmill()));
    expect(tm.state.connected).toBe(true);
  });

  it('a connection lost while the treadmill is read is not-connected, not superseded: nothing took over', async () => {
    const dev = new FakeTreadmill();
    const read = dev.read.bind(dev);
    dev.read = (s, c) => { if (c === 0x2acc) dev.disconnect(); return read(s, c); };
    const tm = make();
    expect(await failure(tm.connect(adapterOf(dev)))).toMatchObject({ code: 'not-connected' });
    expect(tm.state.connected).toBe(false);
  });

  it('a connection lost while the Control Point is subscribed is not-connected too, not the error of the adapter', async () => {
    const dev = new FakeTreadmill();
    dev.subscribe = async () => { dev.disconnect(); throw new Error('NetworkError'); };
    const tm = make();
    let gone = 0;
    tm.on('disconnected', () => { gone++; });
    expect(await failure(tm.connect(adapterOf(dev)))).toMatchObject({ code: 'not-connected' });
    expect(gone).toBe(1);
  });

  it('a connection lost while control is asked for, the last step, is not-connected too', async () => {
    const dev = new FakeTreadmill();
    dev.writeImpl = async () => { dev.disconnect(); throw new Error('NetworkError'); };
    const tm = make();
    expect(await failure(tm.connect(adapterOf(dev)))).toMatchObject({ code: 'not-connected' });
    expect(tm.state.connected).toBe(false);
  });

  it('a request for control that fails on a connection that stands does not fail connect()', async () => {
    const dev = new FakeTreadmill();
    dev.writeImpl = async () => { throw new Error('busy'); };
    const tm = make();
    expect(await failure(tm.connect(adapterOf(dev)))).toBe('connected');
    expect(tm.state.connected).toBe(true);
  });

  it('a device without FTMS that stays connected still gives the error of the adapter', async () => {
    const dev = new FakeTreadmill();
    dev.subscribe = async () => { throw new Error('no such service'); };
    expect(await failure(make().connect(adapterOf(dev)))).toEqual(new Error('no such service'));
    expect(dev.connected).toBe(false);
  });

  it('disconnect() while the device is being chosen, and then the picker is closed: not-connected', async () => {
    let close!: (e: Error) => void;
    const picker = new Promise<void>((_, reject) => { close = reject; });
    const tm = make();
    const connecting = failure(tm.connect(adapterOf(new FakeTreadmill(), picker)));
    tm.disconnect();
    close(new Error('NotFoundError'));
    expect(await connecting).toMatchObject({ code: 'not-connected' });
  });

  it('a second connect() while the first is still being made does not take the warning of a failed Stop away', async () => {
    const dev = new FakeTreadmill();
    const { passed, open } = gate();
    const read = dev.read.bind(dev);
    dev.read = async (s, c) => { await passed; return read(s, c); };
    const tm = make();
    const first = failure(tm.connect(adapterOf(dev)));
    await new Promise(r => setTimeout(r));
    dev.speed(4);
    dev.writeImpl = async () => { throw new Error('radio'); };
    await tm.stop();
    expect(await failure(tm.connect(adapterOf(dev, Promise.reject(new Error('picker closed')))))).toEqual(new Error('picker closed'));
    expect(tm.state.stopFailed).toBe(true);
    open();
    await first;
  });

  it('a Stop that failed before the connection was ready still warns afterwards', async () => {
    const dev = new FakeTreadmill();
    const { passed, open } = gate();
    const read = dev.read.bind(dev);
    dev.read = async (s, c) => { await passed; return read(s, c); };
    const tm = make();
    const connecting = tm.connect(adapterOf(dev));
    await new Promise(r => setTimeout(r));
    dev.speed(4);
    dev.writeImpl = async () => { throw new Error('radio'); };
    expect(await tm.stop()).toBe(false);
    open();
    await connecting;
    expect(tm.state.stopFailed).toBe(true);
    dev.writeImpl = async () => {};
    await tm.stop();
    expect(tm.state.stopFailed).toBe(false);
  });
});

describe('a listener that fails is reported, never thrown (an uncaught error would end a Node process while the belt runs)', () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

  it.each([
    ['throws', () => { throw new Error('display broke'); }],
    ['rejects', async () => { await Promise.resolve(); throw new Error('display broke'); }],
  ])('one that %s: the console gets the error where there is no reportError (Node)', async (_how, listener) => {
    vi.stubGlobal('reportError', undefined);
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { tm, dev } = await rig();
    tm.on('data', listener);
    dev.speed(2);
    await new Promise(r => setTimeout(r));
    expect(log).toHaveBeenCalledExactlyOnceWith(new Error('display broke'));
    expect(await tm.stop()).toBe(true);
    expect(dev.writes).toEqual(['08 01']);
  });

  it('in a browser it is an uncaught error of the page, as before (reportError)', async () => {
    const report = vi.fn();
    vi.stubGlobal('reportError', report);
    const { tm, dev } = await rig();
    tm.on('data', () => { throw new Error('display broke'); });
    dev.speed(2);
    await new Promise(r => setTimeout(r));
    expect(report).toHaveBeenCalledExactlyOnceWith(new Error('display broke'));
  });
});

describe('the speed limit (promise 1)', () => {
  it('never commands above the limit', async () => {
    const { tm, dev } = await rig({ speedLimit: 4 });
    dev.speed(3.8);
    expect(tm.setSpeed(7)).toBe(4);
    // Waits for the write (#28 G: asserting at once passed on an empty list)
    await vi.waitFor(() => expect(dev.writes).toContain('02 90 01'));
    expect(dev.writes.filter(w => w.startsWith('02'))).toEqual(['02 90 01']);
  });

  it('above 6 km/h only with a confirmation, otherwise 6 km/h and a notice', async () => {
    expect(createTreadmill({ speedLimit: 8 }).state.speedLimit).toBe(6);
    const { tm, notices } = await rig();
    tm.setLimits({ speedLimit: 8 });
    expect(tm.state.speedLimit).toBe(6);
    expect(notices).toContainEqual({ code: 'limit-unconfirmed', requested: 8, applied: 6 });
    tm.setLimits({ speedLimit: 8, limitConfirmed: true });
    expect(tm.state.speedLimit).toBe(8);
    expect(tm.state.effectiveMax).toBe(8);
  });

  it('the confirmation belongs to the value it came with', async () => {
    const { tm } = await rig({ speedLimit: 8, limitConfirmed: true });
    expect(tm.state.speedLimit).toBe(8);
    tm.setLimits({ speedLimit: 7 });
    expect(tm.state.speedLimit).toBe(6);
  });

  it('lowering never needs it, and nonsense keeps the limit in force (#28 D)', async () => {
    const { tm } = await rig();
    tm.setLimits({ speedLimit: 3 });
    expect(tm.state.speedLimit).toBe(3);
    tm.setLimits({ speedLimit: Number.NaN });
    expect(tm.state.speedLimit).toBe(3);
    tm.setLimits({ speedLimit: Number.POSITIVE_INFINITY, limitConfirmed: true });
    expect(tm.state.speedLimit).toBe(3);
  });

  it('nonsense given when the treadmill is made is the default limit', () => {
    expect(createTreadmill({ speedLimit: Number.NaN }).state.speedLimit).toBe(DEFAULT_SPEED_LIMIT);
  });

  it('a lowered limit is reached in one command, not in steps: the exception to promise 2 (#28 B)', async () => {
    const { tm, dev } = await rig();
    dev.speed(6); // running at 6 (started on the treadmill)
    tm.setLimits({ speedLimit: 1 });
    await vi.waitFor(() => expect(dev.writes).toEqual(['02 64 00']));
  });

  it('a queued speed command is withdrawn when the treadmill reports a stop (#28 F)', async () => {
    const { tm, dev } = await rig();
    dev.speed(2);
    let release!: () => void;
    dev.writeImpl = () => new Promise(r => { release = r; });
    void tm.setIncline(2); // holds the queue
    tm.setSpeed(2.5); // waits behind it
    dev.machineStatus(0x02, 0x01);
    dev.writeImpl = async () => {};
    release();
    await vi.waitFor(() => expect(dev.writes).toEqual(['03 14 00']));
    await new Promise(r => setTimeout(r, 10));
    expect(dev.writes).toEqual(['03 14 00']);
  });

  it('a ramp step waiting in the queue is withdrawn when the limit is lowered below it, and the lowered limit goes out instead (#34)', async () => {
    const { tm, dev, notices } = await rig();
    dev.speed(4);
    let release!: () => void;
    dev.writeImpl = () => new Promise(r => { release = r; });
    void tm.setIncline(2); // holds the queue
    tm.setSpeed(5.5); // the step 4.5 (02 c2 01) waits behind it
    await new Promise(r => setTimeout(r, 0));
    tm.setLimits({ speedLimit: 4 }); // the limit is lowered while the step waits
    dev.writeImpl = async () => {};
    release();
    await vi.waitFor(() => expect(dev.writes).toContain('02 90 01'));
    await new Promise(r => setTimeout(r, 10));
    expect(dev.writes).toEqual(['03 14 00', '02 90 01']);
    expect(notices).toContainEqual({ code: 'write-dropped', bytes: '02 c2 01' });
    expect(notices).not.toContainEqual({ code: 'ramp-aborted' });
    expect(tm.state.target).toBe(4);
  });

  it('a stop reported while a start waits in the queue does not withdraw the start (#28 F)', async () => {
    const { tm, dev } = await rig();
    let release!: () => void;
    dev.writeImpl = () => new Promise(r => { release = r; });
    void tm.setIncline(2); // holds the queue
    const started = tm.start();
    await new Promise(r => setTimeout(r, 0));
    dev.machineStatus(0x02, 0x01); // the echo of an earlier stop
    dev.writeImpl = async () => {};
    release();
    await started;
    expect(dev.writes.slice(0, 4)).toEqual(['03 14 00', '00', '02 64 00', '07']);
  });

  it('forgets the speed asked for when the connection ends: a new one does not ramp to it (#28 E)', async () => {
    const { tm, dev, adapter } = await rig();
    dev.speed(2);
    tm.setSpeed(3);
    dev.disconnect();
    await tm.connect(adapter);
    dev.writes = [];
    expect(await tm.start()).toBe(true);
    dev.speed(1);
    await new Promise(r => setTimeout(r, 10));
    expect(dev.writes.filter(w => w.startsWith('02'))).toEqual(['02 64 00']);
    expect(tm.state.target).toBeNull();
  });

  it('a raw Set Speed above the limit is blocked', async () => {
    const { tm, dev } = await rig({ speedLimit: 4 });
    expect(await tm.sendRaw([0x02, 0xf4, 0x01])).toEqual({ action: 'blocked', reason: { code: 'console-over-limit', kmh: 5, max: 4 } });
    expect(dev.writes).toEqual([]);
  });

  it('a lower limit brings the target down and says so', async () => {
    const { tm, dev, notices } = await rig();
    dev.speed(5);
    tm.setSpeed(5);
    tm.setLimits({ speedLimit: 4 });
    expect(tm.state.target).toBe(4);
    expect(notices).toContainEqual({ code: 'limit-lowered', kmh: 4 });
  });
});

describe('start (promise 3) and stop (promise 4)', () => {
  it('sets the lowest speed before Start', async () => {
    const { tm, dev } = await rig();
    expect(await tm.start()).toBe(true);
    expect(dev.writes).toEqual(['00', '02 64 00', '07']);
    expect(tm.state.belt).toBe('starting');
  });

  it('a start speed that could not be written: no Start, false, a notice', async () => {
    const { tm, dev, notices } = await rig();
    dev.writeImpl = async d => { if (hex(dataView(Array.from(d))) === '02 64 00') throw new Error('GATT busy'); };
    expect(await tm.start()).toBe(false);
    expect(dev.writes).toEqual(['00']);
    expect(notices).toContainEqual({ code: 'start-speed-failed' });
    expect(tm.state.belt).not.toBe('starting');
  });

  it('a start speed the treadmill refuses (80 02 03) between Set Speed and Start: no Start', async () => {
    const { tm, dev, notices } = await rig();
    dev.writeImpl = async d => { if (d[0] === 0x02) queueMicrotask(() => dev.answer(0x02, 3)); };
    expect(await tm.start()).toBe(false);
    expect(dev.writes).toEqual(['00', '02 64 00']);
    expect(notices).toContainEqual({ code: 'speed-refused' });
    expect(notices).toContainEqual({ code: 'start-speed-failed' });
  });

  it('a start speed the treadmill accepts (80 02 01) is followed by Start', async () => {
    const { tm, dev } = await rig();
    dev.writeImpl = async d => { if (d[0] === 0x02) queueMicrotask(() => dev.answer(0x02, 1)); };
    expect(await tm.start()).toBe(true);
    expect(dev.writes).toEqual(['00', '02 64 00', '07']);
  });

  it('an answer that arrives before the start speed was written is not its answer: a stray 80 02 01, then the refusal: no Start', async () => {
    const { tm, dev } = await rig();
    dev.writeImpl = async d => {
      if (d[0] === 0x00) dev.answer(0x02, 1); // a late success of an earlier Set Speed, while Control is asked for
      if (d[0] === 0x02) queueMicrotask(() => dev.answer(0x02, 3));
    };
    expect(await tm.start()).toBe(false);
    expect(dev.writes).toEqual(['00', '02 64 00']);
  });

  it('the answer to a raw Set Speed that was written before the start speed is not the answer to it: success for the console, refusal for the start: no Start', async () => {
    const { tm, dev } = await rig();
    let raw: Promise<unknown> | undefined;
    dev.writeImpl = async d => {
      if (d[0] === 0x00) raw = tm.sendRaw([0x02, 0x6e, 0x00]); // goes out between Request Control and the start speed
      // the console's success comes late, together with the refusal of the start speed that was written after it
      if (d[0] === 0x02 && d[1] === 0x64) queueMicrotask(() => { dev.answer(0x02, 1); dev.answer(0x02, 3); });
    };
    expect(await tm.start()).toBe(false);
    expect(await raw).toEqual({ action: 'sent', ok: true });
    expect(dev.writes).toEqual(['00', '02 6e 00', '02 64 00']);
  });

  it('a raw Set Speed whose write failed leaves nothing behind: the refusal of the start speed still blocks Start', async () => {
    const { tm, dev } = await rig();
    dev.writeImpl = async d => {
      if (d[0] === 0x02 && d[1] === 0x6e) throw new Error('GATT busy');
      if (d[0] === 0x02 && d[1] === 0x64) queueMicrotask(() => dev.answer(0x02, 3));
    };
    await tm.sendRaw([0x02, 0x6e, 0x00]);
    expect(await tm.start()).toBe(false);
    expect(dev.writes).not.toContain('07');
  });

  it('an earlier Set Speed that was answered more than 1 s late: its success is not the answer to the start speed, whose refusal follows: no Start', async () => {
    const { tm, dev } = await rig();
    expect(await tm.sendRaw([0x02, 0x6e, 0x00])).toEqual({ action: 'sent', ok: true }); // no answer in time
    clock = 1200;
    dev.writeImpl = async d => {
      // the late success of the console's Set Speed, then the refusal of the start speed
      if (d[0] === 0x02 && d[1] === 0x64) queueMicrotask(() => { dev.answer(0x02, 1); dev.answer(0x02, 3); });
    };
    expect(await tm.start()).toBe(false);
    expect(dev.writes).toEqual(['02 6e 00', '00', '02 64 00']);
  });

  it('after a failed start the speed asked for is kept: the next start ramps up to it again', async () => {
    const { tm, dev } = await rig();
    dev.speed(0);
    tm.setSpeed(3);
    dev.writeImpl = async d => { if (d[0] === 0x02) queueMicrotask(() => dev.answer(0x02, 3)); };
    expect(await tm.start()).toBe(false);
    dev.writeImpl = async () => {};
    dev.writes = [];
    expect(await tm.start()).toBe(true);
    expect(tm.state.target).toBe(3);
  });

  it('a treadmill that gives no answer to Set Speed delays Start by up to SPEED_ANSWER_MS (1 s), then Start goes out', async () => {
    const waits: number[] = [];
    const dev = new FakeTreadmill();
    const tm = createTreadmill({ clock: { now: () => 0, wait: async ms => { waits.push(ms); } } });
    await tm.connect({ kind: 'fake', availability: async () => ({ ok: true }), requestDevice: async () => dev });
    dev.writes = [];
    expect(await tm.start()).toBe(true);
    expect(waits).toContain(1000);
    expect(dev.writes).toEqual(['00', '02 64 00', '07']);
  });

  it('a limit below the lowest speed of the treadmill: no Start', async () => {
    const dev = new FakeTreadmill();
    dev.readable.set('1826/2ad4', [200, 0, 0x20, 0x03, 10, 0]); // lowest speed 2 km/h
    const tm = createTreadmill({ clock: { now: () => 0, wait: async () => {} }, speedLimit: 1.5 });
    const notices: Notice[] = [];
    tm.on('notice', n => notices.push(n));
    await tm.connect({ kind: 'fake', availability: async () => ({ ok: true }), requestDevice: async () => dev });
    dev.writes = [];
    expect(await tm.start()).toBe(false);
    expect(dev.writes).toEqual(['00']);
    expect(notices).toContainEqual({ code: 'no-allowed-speed', min: 2, max: 1.5 });
    expect(notices).toContainEqual({ code: 'start-speed-failed' });
  });

  it('a treadmill that stopped reporting after a last slow reading can be started again', async () => {
    const { tm, dev } = await rig();
    dev.speed(0.5);
    clock = 6000;
    expect(await tm.start()).toBe(true);
    expect(dev.writes).toEqual(['00', '02 64 00', '07']);
  });

  it('a late answer after the wait is over has no effect, and nobody is left listening', async () => {
    const { tm, dev } = await rig();
    expect(await tm.start()).toBe(true); // no answer: the clock's wait ends at once
    dev.answer(0x02, 3);
    expect(dev.writes).toEqual(['00', '02 64 00', '07']);
  });

  it('on a moving belt: no Set Speed below the speed of the belt, no Start (the readings may be old)', async () => {
    const { tm, dev, notices } = await rig();
    await tm.start();
    dev.speed(5);
    dev.writes = [];
    clock = 60_000;
    expect(await tm.start()).toBe(false);
    expect(dev.writes).toEqual([]);
    expect(notices).toContainEqual({ code: 'start-belt-moving' });
    expect(tm.state.belt).not.toBe('starting');
  });

  it.each(['stop', 'pause'] as const)('after %s, Start ramps up again to the speed the belt had, from the lowest speed', async how => {
    const { tm, dev } = await rig();
    dev.speed(3.5);
    tm.setSpeed(3.5);
    clock = 10_000;
    await tm[how]();
    expect(tm.state.target).toBe(null);
    dev.speed(0);
    clock = 20_000;
    dev.writes = [];
    expect(await tm.start()).toBe(true);
    expect(dev.writes).toEqual(['00', '02 64 00', '07']);
    expect(tm.state.target).toBe(3.5);
    // Nothing more until the belt moves; then the ramp, step by step
    clock = 22_000;
    dev.speed(1);
    await vi.waitFor(() => expect(dev.writes.at(-1)).toBe('02 96 00'));
  });

  it('a speed chosen after the stop counts, not the one before', async () => {
    const { tm, dev } = await rig();
    dev.speed(3.5);
    tm.setSpeed(3.5);
    await tm.stop();
    dev.speed(0);
    tm.setSpeed(2);
    await tm.start();
    expect(tm.state.target).toBe(2);
  });

  it('stop goes out and the program is told', async () => {
    const { tm, dev } = await rig();
    const ended = vi.fn();
    tm.on('ended', ended);
    dev.speed(3);
    expect(await tm.stop()).toBe(true);
    expect(dev.writes).toEqual(['08 01']);
    expect(ended).toHaveBeenCalledWith({ reason: 'stop' });
    expect(tm.state.belt).toBe('stopping');
  });

  it('a listener that throws never keeps a Stop from going out', async () => {
    const { tm, dev } = await rig();
    tm.on('ended', () => { throw new Error('display broke'); });
    tm.on('phase', () => { throw new Error('display broke'); });
    const errors = vi.spyOn(globalThis, 'queueMicrotask').mockImplementation(() => {});
    expect(await tm.stop()).toBe(true);
    expect(dev.writes).toEqual(['08 01']);
    errors.mockRestore();
  });

  it('a Stop that never goes through says that the person has to stop the belt', async () => {
    const { tm, dev } = await rig();
    const failed = vi.fn();
    tm.on('stopFailed', failed);
    dev.writeImpl = async () => { throw new Error('GATT busy'); };
    expect(await tm.stop()).toBe(false);
    expect(failed).toHaveBeenLastCalledWith(true);
    expect(tm.state.stopFailed).toBe(true);
  });

  it('a refused Stop on a moving belt says the same (promise 5)', async () => {
    const { tm, dev } = await rig();
    dev.speed(3);
    dev.answer(0x08, 4);
    expect(tm.state.stopFailed).toBe(true);
  });
});

describe('the buttons', () => {
  it('Stop is there whenever the treadmill is connected, whatever the belt does', async () => {
    const { tm, dev } = await rig();
    expect(tm.state.controls.stop).toBe(true);
    dev.speed(4);
    await tm.start();
    tm.setProgramActive(true);
    expect(tm.state.controls).toMatchObject({ start: false, stop: true });
  });

  it('Start is locked while the belt is starting, runs or a program runs', async () => {
    const { tm, dev } = await rig();
    dev.speed(0);
    expect(tm.state.controls.start).toBe(true);
    await tm.start();
    expect(tm.state.controls.start).toBe(false);
    clock = 5000;
    dev.speed(0);
    expect(tm.state.controls.start).toBe(true);
    tm.setProgramActive(true);
    expect(tm.state.controls.start).toBe(false);
  });
});

describe('the treadmill stops by itself (promise 7)', () => {
  it.each([
    [[0x02, 0x01], 'machine-stopped'],
    [[0x02, 0x02], 'machine-paused'],
    [[0x03], 'safety-key'],
  ] as const)('Machine Status %j ends the program and the ramp', async (bytes, reason) => {
    const { tm, dev } = await rig();
    const ended = vi.fn();
    tm.on('ended', ended);
    dev.speed(2);
    tm.setSpeed(4);
    dev.machineStatus(...bytes);
    expect(ended).toHaveBeenCalledWith({ reason });
    expect(tm.state.target).toBeNull();
  });

  it('a belt that stands still while a program wants a speed ends the program', async () => {
    const { tm, dev } = await rig();
    const ended = vi.fn();
    tm.on('ended', ended);
    tm.setProgramActive(true);
    dev.speed(2);
    tm.setSpeed(3, { source: 'program' });
    clock = 1000; dev.speed(0);
    clock = 9000; dev.speed(0);
    expect(ended).toHaveBeenCalledWith({ reason: 'standstill' });
    expect(tm.state.target).toBeNull();
  });

  it('in 0.x only a program watches for standstill, a speed set by hand does not', async () => {
    const { tm, dev } = await rig();
    const ended = vi.fn();
    tm.on('ended', ended);
    tm.setProgramActive(true);
    dev.speed(2);
    tm.setSpeed(3);
    clock = 1000; dev.speed(0);
    clock = 9000; dev.speed(0);
    expect(ended).not.toHaveBeenCalled();
  });

  it('the end of a program ends the watch', async () => {
    const { tm, dev } = await rig();
    const ended = vi.fn();
    tm.on('ended', ended);
    tm.setProgramActive(true);
    dev.speed(2);
    tm.setSpeed(3, { source: 'program' });
    tm.setProgramActive(false);
    tm.setProgramActive(true);
    clock = 1000; dev.speed(0);
    clock = 9000; dev.speed(0);
    expect(ended).not.toHaveBeenCalled();
  });
});

describe('ended comes once per run of the belt', () => {
  /** A rig whose belt runs at 3 km/h after a start, with every ended reason recorded */
  async function running() {
    const r = await rig();
    const reasons: string[] = [];
    r.tm.on('ended', e => reasons.push(e.reason));
    r.dev.speed(0);
    await r.tm.start();
    r.dev.speed(3);
    return { ...r, reasons };
  }

  it.each([
    ['stop', [0x02, 0x01]],
    ['pause', [0x02, 0x02]],
  ] as const)('%s, then the treadmill reporting it, is one ended', async (how, report) => {
    const { tm, dev, reasons } = await running();
    await (how === 'stop' ? tm.stop() : tm.pause());
    dev.machineStatus(...report);
    expect(reasons).toEqual([how]);
  });

  it('a raw stop, then the treadmill reporting it, is one ended', async () => {
    const { tm, dev, reasons } = await running();
    await tm.sendRaw([0x08, 0x01]);
    dev.machineStatus(0x02, 0x01);
    expect(reasons).toEqual(['console']);
  });

  it('the treadmill stopping by itself still forgets the ramp after the app stopped', async () => {
    const { tm, dev } = await running();
    await tm.stop();
    tm.setSpeed(4);
    dev.machineStatus(0x02, 0x01);
    expect(tm.state.target).toBeNull();
  });

  it('after a new start, the next end is told again', async () => {
    const { tm, dev, reasons } = await running();
    await tm.stop();
    dev.speed(0);
    await tm.start();
    dev.speed(3);
    dev.machineStatus(0x03);
    expect(reasons).toEqual(['stop', 'safety-key']);
  });

  it('a belt started on the treadmill itself is a new run', async () => {
    const { tm, dev, reasons } = await running();
    await tm.stop();
    dev.speed(0);
    dev.machineStatus(0x04);
    dev.machineStatus(0x02, 0x01);
    expect(reasons).toEqual(['stop', 'machine-stopped']);
  });

  it('a belt measured moving again after it stood is a new run, even without a Machine Status', async () => {
    const { tm, dev, reasons } = await running();
    await tm.stop();
    dev.speed(0);
    dev.speed(2.5);
    dev.machineStatus(0x02, 0x01);
    expect(reasons).toEqual(['stop', 'machine-stopped']);
  });

  it('a belt that still slows down after a stop is not a new run', async () => {
    const { tm, dev, reasons } = await running();
    await tm.stop();
    dev.speed(2);
    dev.speed(1);
    dev.machineStatus(0x02, 0x01);
    expect(reasons).toEqual(['stop']);
  });

  it('a program that starts after an end always gets its own end', async () => {
    const { tm, dev, reasons } = await running();
    await tm.stop();
    tm.setProgramActive(true);
    dev.machineStatus(0x02, 0x01);
    expect(reasons).toEqual(['stop', 'machine-stopped']);
  });

  it('a new connection is a new run', async () => {
    const { tm, dev, adapter, reasons } = await running();
    await tm.stop();
    dev.disconnect();
    await tm.connect(adapter);
    dev.speed(3);
    dev.machineStatus(0x02, 0x01);
    expect(reasons).toEqual(['stop', 'machine-stopped']);
  });
});

describe('incline', () => {
  it('is clamped to the range the treadmill reported', async () => {
    const { tm, dev } = await rig();
    expect(await tm.setIncline(15)).toBe(true);
    expect(dev.writes).toEqual(['03 64 00']);
  });

  it('never throws, and an unreadable range uses a safe one (#28 C)', async () => {
    const dev = new FakeTreadmill();
    dev.readable.delete('1826/2ad5');
    const tm = createTreadmill({ clock: { now: () => 0, wait: async () => {} } });
    await tm.connect({ kind: 'fake', availability: async () => ({ ok: true }), requestDevice: async () => dev });
    dev.writes = [];
    await expect(tm.setIncline(Infinity)).resolves.toBe(false);
    await expect(tm.setIncline(5000)).resolves.toBe(false);
    expect(dev.writes).toEqual([]);
    expect(await tm.setIncline(300)).toBe(true);
    expect(await tm.setIncline(-5)).toBe(true);
    expect(dev.writes).toEqual(['03 96 00', '03 00 00']); // 15 % and 0 %, not 300 % or downhill
  });
});

describe('raw commands (experiment console)', () => {
  it('a raw Start is only sent once confirmed', async () => {
    const { tm, dev } = await rig();
    expect(await tm.sendRaw([0x07])).toEqual({ action: 'needs-confirmation' });
    expect(dev.writes).toEqual([]);
    expect(await tm.sendRaw([0x07], { confirmed: true })).toEqual({ action: 'sent', ok: true });
    expect(dev.writes).toEqual(['07']);
    expect(tm.state.maybeRunning).toBe(true);
  });

  it('a raw stop ends the program and the ramp, and goes out at once', async () => {
    const { tm, dev } = await rig();
    const ended = vi.fn();
    tm.on('ended', ended);
    dev.speed(2);
    tm.setSpeed(3);
    dev.writes = [];
    expect(await tm.sendRaw([0x08, 0x01])).toEqual({ action: 'sent', ok: true });
    expect(ended).toHaveBeenCalledWith({ reason: 'console' });
    expect(tm.state.target).toBeNull();
    expect(dev.writes.at(-1)).toBe('08 01');
  });

  it('a raw Stop during a Start leaves nothing to start the belt after it (#27 B)', async () => {
    const { tm, dev } = await rig();
    let release!: () => void;
    dev.writeImpl = d => (d[0] === 0x00 ? new Promise(r => { release = r; }) : Promise.resolve());
    const starting = tm.start();
    await Promise.resolve();
    const raw = tm.sendRaw([0x08, 0x01]);
    release();
    expect(await starting).toBe(false);
    await raw;
    expect(dev.writes.slice(dev.writes.indexOf('08 01') + 1)).toEqual([]);
  });

  it('a raw Stop that does not get through is sent again and warns, like a Stop (#27 B)', async () => {
    const { tm, dev } = await rig();
    dev.speed(2);
    dev.writeImpl = async () => { throw new Error('GATT busy'); };
    const failed = vi.fn();
    tm.on('stopFailed', failed);
    expect(await tm.sendRaw([0x08, 0x01])).toEqual({ action: 'sent', ok: false });
    expect(failed).toHaveBeenCalledWith(true);
    expect(tm.state.stopFailed).toBe(true);
  });

  it('a Stop that went through but was refused afterwards (80 08 04) still warns when no speed was ever reported (#27 D)', async () => {
    const { tm, dev } = await rig();
    expect(await tm.start()).toBe(true);
    expect(await tm.stop()).toBe(true);
    dev.answer(0x08, 4);
    expect(tm.state.stopFailed).toBe(true);
  });

  it('a Stop refused on a belt that was never started and never reported a speed warns nobody', async () => {
    const { tm, dev } = await rig();
    expect(await tm.stop()).toBe(true);
    dev.answer(0x08, 4);
    expect(tm.state.stopFailed).toBe(false);
  });

  it('a raw Pause is a Pause with the reason console', async () => {
    const { tm, dev } = await rig();
    const ended = vi.fn();
    tm.on('ended', ended);
    expect(await tm.sendRaw([0x08, 0x02])).toEqual({ action: 'sent', ok: true });
    expect(ended).toHaveBeenCalledWith({ reason: 'console' });
    expect(dev.writes.at(-1)).toBe('08 02');
  });

  it('anything that is not a byte is blocked, so the check sees what is sent (#24)', async () => {
    const { tm, dev } = await rig({ speedLimit: 4 });
    const bad = { action: 'blocked', reason: { code: 'console-bad-bytes' } };
    for (const bytes of [[0x102, 0xff, 0xff], [2.5, 0xb0, 0x04], [0x02, -1, 0xff], [0x107], [0x106, 0x64], [NaN], []]) {
      expect(await tm.sendRaw(bytes)).toEqual(bad);
      expect(await tm.sendRaw(bytes, { confirmed: true })).toEqual(bad);
    }
    expect(dev.writes).toEqual([]);
  });

  it('a list that answers differently each time it is read sends what was checked (#24)', async () => {
    const { tm, dev } = await rig({ speedLimit: 4 });
    let reads = 0;
    const shifty = [0x02, 0, 0x00];
    // the first read of the second byte says 0x64 (1.00 km/h, the base of the ramp), every later one 0xff (2.55 km/h, a jump the check blocks)
    Object.defineProperty(shifty, 1, { get: () => (reads++ === 0 ? 0x64 : 0xff) });
    expect(await tm.sendRaw(shifty)).toEqual({ action: 'sent', ok: true });
    expect(dev.writes).toEqual(['02 64 00']);
    expect(reads).toBe(1);
  });

  it('a huge list is blocked and nothing is sent', async () => {
    const { tm, dev } = await rig({ speedLimit: 4 });
    const bad = { action: 'blocked', reason: { code: 'console-bad-bytes' } };
    const huge: number[] = [];
    huge.length = 2 ** 32 - 1; // holes only: copying them would hang the main thread
    expect(await tm.sendRaw(huge)).toEqual(bad);
    expect(await tm.sendRaw(Array.from({ length: 513 }, () => 0))).toEqual(bad);
    expect(dev.writes).toEqual([]);
  });

  it('nothing without a connection', async () => {
    const tm = createTreadmill();
    expect(await tm.sendRaw([0x00])).toEqual({ action: 'not-connected' });
  });
});

describe('nothing is set while the belt coasts down after a stop (#25)', () => {
  const flush = () => new Promise(r => setTimeout(r, 5));
  const setSpeeds = (dev: FakeTreadmill) => dev.writes.filter(w => w.startsWith('02'));

  async function coasting(how: 'stop' | 'pause' | 'machine-stopped' | 'safety-key' | 'raw-stop') {
    const r = await rig();
    r.dev.speed(4);
    r.tm.setSpeed(4);
    clock += 10_000;
    await flush();
    if (how === 'stop') await r.tm.stop();
    else if (how === 'pause') await r.tm.pause();
    else if (how === 'raw-stop') await r.tm.sendRaw([0x08, 0x01]);
    else if (how === 'machine-stopped') r.dev.machineStatus(0x02, 0x01);
    else r.dev.machineStatus(0x03);
    r.dev.writes = [];
    return r;
  }

  it.each(['stop', 'pause', 'machine-stopped', 'safety-key', 'raw-stop'] as const)(
    'after %s, a speed asked for while the belt decelerates is held, not written', async how => {
      const { tm, dev } = await coasting(how);
      for (const kmh of [3.5, 2.5, 1.5, 0.6]) { dev.speed(kmh); tm.setSpeed(5); clock += 2000; }
      clock += 5000;
      dev.speed(0.2);
      await flush();
      expect(setSpeeds(dev)).toEqual([]);
      expect(tm.state.target).toBe(5);
    });

  it('a speed held through the coast-down goes out only after Start and a moving belt', async () => {
    const { tm, dev } = await coasting('stop');
    dev.speed(3.5);
    tm.setSpeed(5);
    dev.speed(0);
    clock += 5000;
    await flush();
    expect(setSpeeds(dev)).toEqual([]);
    await tm.start();
    expect(setSpeeds(dev)).toEqual(['02 64 00']); // only the start speed
    dev.writes = [];
    clock += 2000;
    dev.speed(1);
    await flush();
    expect(setSpeeds(dev)).toEqual(['02 96 00']); // the first ramp step: 1.0 + maxStep 0.5 (promise 2)
  });

  it('a start that fails during the coast-down does not end the wait: 3.5, 0, start fails, 2.5, 2, 1.5', async () => {
    const { tm, dev, notices } = await coasting('stop');
    dev.speed(3.5);
    tm.setSpeed(5);
    dev.speed(0); // one spurious 0.0 (#49): Start is not refused as on a moving belt
    dev.writeImpl = async d => { if (d[0] === 0x02) throw new Error('GATT busy'); };
    expect(await tm.start()).toBe(false);
    expect(notices).toContainEqual({ code: 'start-speed-failed' });
    dev.writeImpl = async () => {};
    dev.writes = [];
    tm.setSpeed(5); // asked for again after the failed start
    for (const kmh of [2.5, 2, 1.5]) { clock += 2000; dev.speed(kmh); }
    await flush();
    expect(setSpeeds(dev)).toEqual([]);
    expect(tm.state.target).toBe(5);
  });

  it('a raw Start whose write fails during the coast-down does not end the wait: 3.5, raw Start fails, 2.5, 2, 1.5', async () => {
    const { tm, dev } = await coasting('stop');
    dev.speed(3.5);
    dev.writeImpl = async d => { if (d[0] === 0x07) throw new Error('GATT busy'); };
    expect(await tm.sendRaw([0x07], { confirmed: true })).toEqual({ action: 'sent', ok: false });
    dev.writeImpl = async () => {};
    dev.writes = [];
    tm.setSpeed(5);
    for (const kmh of [2.5, 2, 1.5]) { clock += 2000; dev.speed(kmh); }
    await flush();
    expect(setSpeeds(dev)).toEqual([]);
    expect(tm.state.target).toBe(5);
  });

  it('a raw Start that went out during the coast-down is a new run: the held speed is ramped once the belt moves', async () => {
    const { tm, dev } = await coasting('stop');
    dev.speed(3.5);
    tm.setSpeed(5);
    expect(await tm.sendRaw([0x07], { confirmed: true })).toEqual({ action: 'sent', ok: true });
    tm.setSpeed(5);
    clock += 2000;
    dev.speed(1);
    await flush();
    expect(setSpeeds(dev)).not.toEqual([]);
  });

  it('a Stop that comes in while a raw Start is on its way keeps the wait: Start 07 held, 08 01, write released, 3.5, 2.5, 1.5', async () => {
    const { tm, dev } = await coasting('stop');
    let release!: () => void;
    dev.writeImpl = d => (d[0] === 0x07 ? new Promise(r => { release = r; }) : Promise.resolve());
    const raw = tm.sendRaw([0x07], { confirmed: true });
    await flush();
    const stopped = tm.sendRaw([0x08, 0x01]);
    tm.setSpeed(5);
    release();
    await raw;
    await stopped;
    dev.writes = [];
    for (const kmh of [3.5, 2.5, 1.5]) { clock += 2000; dev.speed(kmh); }
    await flush();
    expect(setSpeeds(dev)).toEqual([]);
    expect(tm.state.target).toBe(5);
  });

  it.each([[[0x03]], [[0x02, 0x01]], [[0x02, 0x02]]])(
    'a stop the treadmill reports (%j) while a raw Start is on its way keeps the wait: 3.5, 2.5, 1.5 send nothing', async report => {
      const { tm, dev } = await coasting('stop');
      let release!: () => void;
      dev.writeImpl = d => (d[0] === 0x07 ? new Promise(r => { release = r; }) : Promise.resolve());
      const raw = tm.sendRaw([0x07], { confirmed: true });
      await flush();
      dev.machineStatus(...report);
      tm.setSpeed(5);
      release();
      await raw;
      dev.writes = [];
      for (const kmh of [3.5, 2.5, 1.5]) { clock += 2000; dev.speed(kmh); }
      await flush();
      expect(setSpeeds(dev)).toEqual([]);
      expect(tm.state.target).toBe(5);
    });

  it.each([[[0x03]], [[0x02, 0x01]], [[0x02, 0x02]]])(
    'a stop the treadmill reports (%j) while start() sends Start keeps the wait: 3.5, 2.5, 1.5 send nothing', async report => {
      const { tm, dev } = await coasting('stop');
      dev.speed(0);
      tm.setSpeed(5);
      let release: (() => void) | undefined;
      dev.writeImpl = d => (d[0] === 0x07 ? new Promise(r => { release = r; }) : Promise.resolve());
      const started = tm.start();
      for (let i = 0; i < 50; i++) {
        if (release) break;
        await flush();
      }
      expect(release).toBeDefined();
      dev.machineStatus(...report);
      release!();
      expect(await started).toBe(false);
      dev.writes = [];
      tm.setSpeed(5); // asked for again after the overtaken start
      for (const kmh of [3.5, 2.5, 1.5]) { clock += 2000; dev.speed(kmh); }
      await flush();
      expect(setSpeeds(dev)).toEqual([]);
      expect(tm.state.target).toBe(5);
    });

  it('a raw Start without a Stop in between still ends the wait', async () => {
    const { tm, dev } = await coasting('stop');
    let release!: () => void;
    dev.writeImpl = d => (d[0] === 0x07 ? new Promise(r => { release = r; }) : Promise.resolve());
    const raw = tm.sendRaw([0x07], { confirmed: true });
    await flush();
    tm.setSpeed(5);
    release();
    await raw;
    clock += 2000;
    dev.speed(1);
    await flush();
    expect(setSpeeds(dev)).not.toEqual([]);
  });

  it('a belt restarted on the console without a reading below 0.1 and without started: once it runs again a lowered limit is sent', async () => {
    const { tm, dev } = await coasting('stop');
    tm.setLimits({ speedLimit: 6 });
    dev.speed(0); // one 0.0, then the treadmill is quiet and is restarted on its own console without a "started"
    clock += 10_000;
    for (const kmh of [1, 2, 3, 4, 4]) { dev.speed(kmh); clock += 1500; } // it runs up from standing: the readings rise
    dev.writes = [];
    tm.setLimits({ speedLimit: 3 });
    for (const kmh of [4, 4]) { dev.speed(kmh); clock += 1500; }
    await flush();
    expect(setSpeeds(dev)).toEqual(['02 2c 01']); // 3.0 in one command, as before the hold existed (promise 2)
  });

  it('a belt that only coasts down (3.5, 3.0, 2.5, 2.0) never counts as steady: nothing is sent', async () => {
    const { tm, dev } = await coasting('stop');
    tm.setSpeed(5);
    for (const kmh of [3.5, 3, 2.5, 2]) { dev.speed(kmh); clock += 1000; }
    await flush();
    expect(setSpeeds(dev)).toEqual([]);
    expect(tm.state.target).toBe(5);
  });

  it('a stopping belt that reports its old speed for a while and holds a value (4, 4, 4, 3, 3, 2 … 0) never counts as running: nothing is sent', async () => {
    const { tm, dev } = await coasting('stop');
    tm.setSpeed(5);
    for (const kmh of [4, 4, 4, 3, 3, 3, 2, 1, 0.5]) { dev.speed(kmh); clock += 1100; }
    await flush();
    expect(setSpeeds(dev)).toEqual([]);
    expect(tm.state.target).toBe(5);
  });

  it('a late Machine Status started while the belt still coasts down does not end the wait', async () => {
    const { tm, dev } = await coasting('stop');
    dev.speed(3.5);
    tm.setSpeed(5);
    dev.machineStatus(0x04); // a Start answered late, or sent by mistake: the belt still decelerates
    for (const kmh of [2.5, 1.5, 0.6]) { clock += 2000; dev.speed(kmh); }
    await flush();
    expect(setSpeeds(dev)).toEqual([]);
    expect(tm.state.target).toBe(5);
  });

  it('a late started after one spurious 0.0 during the coast-down does not end the wait (#49)', async () => {
    const { tm, dev } = await coasting('stop');
    tm.setSpeed(5);
    for (const kmh of [3.5, 0, 2.5]) { dev.speed(kmh); clock += 600; }
    dev.machineStatus(0x04);
    for (const kmh of [2, 1.5]) { clock += 2000; dev.speed(kmh); }
    await flush();
    expect(setSpeeds(dev)).toEqual([]);
    expect(tm.state.target).toBe(5);
  });

  it('a started right after one spurious 0.0 does not end the wait: 3.5, 0, started, 2.5, 2, 1.5 (#49)', async () => {
    const { tm, dev } = await coasting('stop');
    tm.setSpeed(5);
    for (const kmh of [3.5, 0]) { dev.speed(kmh); clock += 300; }
    dev.machineStatus(0x04);
    for (const kmh of [2.5, 2, 1.5]) { clock += 2000; dev.speed(kmh); }
    await flush();
    expect(setSpeeds(dev)).toEqual([]);
    expect(tm.state.target).toBe(5);
  });

  it('a belt that stands (two readings below 0.1, 1 s apart) and is started on the treadmill is a new run: the held speed is ramped', async () => {
    const { tm, dev } = await coasting('stop');
    dev.speed(3.5);
    tm.setSpeed(5);
    dev.speed(0);
    clock += 1000;
    dev.speed(0); // standing confirmed
    dev.machineStatus(0x04);
    clock += 2000;
    dev.speed(1);
    clock += 2000;
    dev.speed(1);
    await flush();
    expect(setSpeeds(dev)).toEqual(['02 96 00']); // the first ramp step: 1.0 + maxStep 0.5 (promise 2)
  });
});

describe('a stop at the treadmill is learned from Training Status 0f, before its Machine Status (#39)', () => {
  const setSpeeds = (dev: FakeTreadmill) => dev.writes.filter(w => w.startsWith('02'));
  /** Time passes for the clock of the library and for its timers */
  const tick = async (ms: number) => { clock += ms; await vi.advanceTimersByTimeAsync(ms); };

  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  /** A ramp from 1.0 to 4.0 km/h with a step every 2 s, the first step (1.5) written */
  async function ramping() {
    const r = await rig({ speedLimit: 4 });
    r.dev.speed(1);
    r.tm.setSpeed(4);
    await tick(0);
    expect(setSpeeds(r.dev)).toEqual(['02 96 00']);
    await tick(2000);
    r.dev.speed(1.5);
    await tick(0);
    expect(setSpeeds(r.dev)).toEqual(['02 96 00', '02 c8 00']);
    return r;
  }

  it('the ramp goes on without the hint (the control for the tests below)', async () => {
    const { dev } = await ramping();
    dev.writes = [];
    await tick(2000);
    await tick(2000);
    expect(setSpeeds(dev)).toEqual(['02 fa 00', '02 2c 01']);
  });

  it('after Post-Workout no further ramp step goes out, though the belt still reports speed (the log of 2026-11-22)', async () => {
    const { tm, dev } = await ramping();
    dev.writes = [];
    dev.trainingStatus(0x0f);
    for (const kmh of [2, 2.5, 3, 3.5, 3]) { dev.speed(kmh); await tick(2000); }
    expect(setSpeeds(dev)).toEqual([]);
    expect(tm.state.target).toBeNull(); // forgotten like after a stop; the next Start ramps up to the speed asked for last
    expect(tm.state.ramping).toBe(false);
  });

  it('the Machine Status that follows 4 to 8 s later changes nothing more', async () => {
    const { dev } = await ramping();
    dev.writes = [];
    dev.trainingStatus(0x0f);
    for (const kmh of [3, 2, 1]) { dev.speed(kmh); await tick(2000); }
    dev.machineStatus(0x02, 0x01);
    dev.speed(0.5);
    await tick(2000);
    expect(setSpeeds(dev)).toEqual([]);
  });

  it('the hold ends with a new run: start() sends the start speed, then the ramp goes on', async () => {
    const { tm, dev } = await ramping();
    dev.trainingStatus(0x0f);
    dev.speed(0);
    await tick(5000);
    await tm.start();
    dev.writes = [];
    await tick(2000);
    dev.speed(1);
    await tick(0);
    expect(setSpeeds(dev)).toEqual(['02 96 00']);
  });

  it('other training statuses change nothing', async () => {
    const { dev } = await ramping();
    dev.writes = [];
    for (const s of [0x01, 0x0d, 0x0e]) dev.trainingStatus(s);
    await tick(2000);
    expect(setSpeeds(dev)).toEqual(['02 fa 00']);
  });

  /** Target chosen while standing, Start, the treadmill counts down in Pre-Workout (0e) and reports a speed meanwhile (#38) */
  async function countdown() {
    const r = await rig({ speedLimit: 4 });
    r.tm.setSpeed(2);
    const starting = r.tm.start();
    await tick(1500);
    await starting;
    r.dev.writes = [];
    r.dev.machineStatus(0x04);
    r.dev.trainingStatus(0x0e);
    return r;
  }

  it('no ramp step goes out during the start countdown (0e), though a speed is reported; after 0d the ramp goes on from 1.0 (#38)', async () => {
    const { dev } = await countdown();
    for (let i = 0; i < 3; i++) { dev.speed(1); await tick(1000); }
    expect(setSpeeds(dev)).toEqual([]); // the treadmill would answer OK and ignore them
    dev.trainingStatus(0x0d);
    await tick(0);
    expect(setSpeeds(dev)).toEqual(['02 96 00']); // 1.0 + maxStep 0.5
    await tick(2000);
    dev.speed(1.5);
    await tick(0);
    expect(setSpeeds(dev)).toEqual(['02 96 00', '02 c8 00']);
  });

  it('a treadmill that never leaves 0e holds the ramp only for COUNTDOWN_MAX_MS after the status, then the ramp goes on as before', async () => {
    const { dev } = await countdown();
    for (let i = 0; i < 7; i++) { dev.speed(1); await tick(1000); }
    expect(setSpeeds(dev)).toEqual([]);
    dev.speed(1);
    await tick(2000);
    expect(setSpeeds(dev)).toEqual(['02 96 00']);
  });

  it('a stop during the countdown ends the hold: after the next Start the ramp needs no 0d (#38)', async () => {
    const { tm, dev } = await countdown();
    dev.speed(1);
    await tick(1000);
    const stopping = tm.stop();
    await tick(1000);
    await stopping;
    dev.speed(0);
    await tick(1500);
    dev.speed(0);
    await tick(1500);
    tm.setSpeed(2);
    const starting = tm.start();
    await tick(1500);
    await starting;
    dev.writes = [];
    dev.speed(1);
    await tick(2000);
    expect(setSpeeds(dev)).toEqual(['02 96 00']); // no 0e came after this Start: nothing is held from the old one
  });

  it('a 0e while the ramp runs is no countdown: the ramp goes on and a lowered limit goes out on time', async () => {
    const { tm, dev } = await ramping();
    dev.writes = [];
    dev.trainingStatus(0x0e);
    await tick(2000);
    dev.speed(2);
    await tick(0);
    expect(setSpeeds(dev)).toEqual(['02 fa 00']);
    tm.setLimits({ speedLimit: 1.5 });
    await tick(2000);
    expect(setSpeeds(dev)).toContain('02 96 00');
  });

  /** Target chosen while standing, then a Start; the start speed is 1.0 */
  async function appStart(during?: (dev: FakeTreadmill) => void) {
    const r = await rig({ speedLimit: 4 });
    r.tm.setSpeed(2);
    if (during) r.dev.writeImpl = async data => { if (data[0] === 0x07) during(r.dev); };
    const starting = r.tm.start();
    await tick(0);
    await starting;
    r.dev.writes = [];
    return r;
  }
  /** The countdown goes on for 2 s with the start speed reported, then 0d: nothing before it, the ramp from 1.0 after it */
  async function heldUntilActive(dev: FakeTreadmill) {
    for (let i = 0; i < 2; i++) { await tick(1000); dev.speed(1); }
    expect(setSpeeds(dev)).toEqual([]);
    dev.trainingStatus(0x0d);
    await tick(0);
  }

  it('a reading at the start speed that comes before the 0e does not end the hold after a Start from the app (#66)', async () => {
    const { dev } = await appStart();
    dev.speed(1);
    dev.machineStatus(0x04);
    dev.trainingStatus(0x0e);
    await heldUntilActive(dev);
    expect(setSpeeds(dev)).toEqual(['02 96 00']);
  });

  it('the same when the reading and the 0e arrive while the Start is still being written (#66)', async () => {
    const { dev } = await appStart(d => { d.speed(1); d.trainingStatus(0x0e); });
    await heldUntilActive(dev);
    expect(setSpeeds(dev)).toEqual(['02 96 00']);
  });

  it('the same when two readings at the start speed confirmed it before the 0e (#66)', async () => {
    const { dev } = await appStart();
    dev.speed(1);
    await tick(1100);
    dev.speed(1);
    dev.trainingStatus(0x0e);
    await heldUntilActive(dev);
    expect(setSpeeds(dev)).toEqual(['02 96 00']);
  });

  it('a belt that reports more than the start speed is running: a 0e after a Start holds nothing then (#66)', async () => {
    const { dev } = await appStart();
    dev.speed(3);
    dev.trainingStatus(0x0e);
    await tick(2000);
    expect(setSpeeds(dev)).toEqual(['02 96 00']);
  });

  it('a reading a few hundredths off the start speed does not end the hold either (#66)', async () => {
    const { dev } = await appStart();
    dev.speed(1.02);
    dev.trainingStatus(0x0e);
    await heldUntilActive(dev);
    expect(setSpeeds(dev)).toEqual(['02 96 00']);
  });

  it('a reading more than 0.1 above the start speed is a running belt: no hold (#66)', async () => {
    const { dev } = await appStart();
    dev.speed(1.15);
    dev.trainingStatus(0x0e);
    await tick(2000);
    expect(setSpeeds(dev)).toEqual(['02 96 00']);
  });

  it('once a faster speed was sent, a late 0e holds nothing: a lowered limit goes out on time (#66)', async () => {
    const { tm, dev } = await appStart();
    dev.speed(1);
    await tick(1500);
    expect(setSpeeds(dev)).toEqual(['02 96 00']);
    dev.speed(1);
    dev.trainingStatus(0x0e);
    dev.speed(1.5);
    tm.setLimits({ speedLimit: 1.2 });
    await tick(2000);
    expect(setSpeeds(dev)).toContain('02 78 00');
  });

  it('after the countdown ended, another 0e holds nothing (#66)', async () => {
    const { dev } = await appStart();
    dev.speed(1);
    dev.trainingStatus(0x0e);
    dev.trainingStatus(0x0d);
    await tick(2000);
    dev.speed(1);
    dev.writes = [];
    dev.trainingStatus(0x0e);
    await tick(2000);
    expect(setSpeeds(dev)).toEqual(['02 c8 00']);
  });

  it('a 0e long after the Start is no countdown, though the belt still runs at the start speed (#66)', async () => {
    const r = await rig({ speedLimit: 4 });
    const starting = r.tm.start();
    await tick(0);
    await starting;
    r.dev.speed(1);
    await tick(9000);
    r.dev.speed(1);
    r.dev.trainingStatus(0x0e);
    r.dev.writes = [];
    r.tm.setSpeed(2);
    await tick(0);
    expect(setSpeeds(r.dev)).toEqual(['02 96 00']);
  });

  it('without a training status the ramp starts as before', async () => {
    const r = await rig({ speedLimit: 4 });
    r.tm.setSpeed(2);
    const starting = r.tm.start();
    await tick(1500);
    await starting;
    r.dev.writes = [];
    r.dev.speed(1);
    await tick(2000);
    expect(setSpeeds(r.dev)).toEqual(['02 96 00']);
  });

  it('a hint without a stop holds a steady belt only for HINT_WINDOW_MS: then a lower speed and a lowered limit are sent (promise 7)', async () => {
    const { tm, dev, notices } = await rig({ speedLimit: 6 });
    dev.speed(5);
    tm.setSpeed(5);
    await tick(10_000);
    dev.writes = [];
    dev.trainingStatus(0x0f);
    for (let i = 0; i < 4; i++) { dev.speed(5); await tick(2000); }
    tm.setLimits({ speedLimit: 3 });
    tm.setSpeed(2);
    dev.speed(5);
    await tick(1000);
    expect(setSpeeds(dev)).toEqual([]); // inside the window nothing goes out
    expect(notices).toContainEqual({ code: 'speed-held-until-moving', kmh: 2 });
    for (let i = 0; i < 4; i++) { dev.speed(5); await tick(1000); }
    dev.speed(5);
    await tick(2000);
    expect(setSpeeds(dev)).toContain('02 2c 01'); // the limit 3.0 goes out once the window has passed
  });

  it('the Machine Status stop within the window makes it the ordinary wait: the window ends nothing', async () => {
    const { tm, dev } = await rig({ speedLimit: 6 });
    dev.speed(5);
    tm.setSpeed(5);
    await tick(10_000);
    dev.writes = [];
    dev.trainingStatus(0x0f);
    let kmh = 5;
    for (let i = 0; i < 5; i++) { kmh -= 0.3; dev.speed(kmh); await tick(1000); }
    dev.machineStatus(0x02, 0x01);
    tm.setSpeed(2);
    for (let i = 0; i < 10; i++) { kmh = Math.max(1, kmh - 0.1); dev.speed(kmh); await tick(1500); }
    expect(setSpeeds(dev)).toEqual([]);
  });

  it('a Stop sent by the app within the window makes it the ordinary wait too', async () => {
    const { tm, dev } = await rig({ speedLimit: 6 });
    dev.speed(5);
    tm.setSpeed(5);
    await tick(10_000);
    dev.trainingStatus(0x0f);
    await tick(1000);
    const stopping = tm.stop();
    await tick(1000);
    await stopping;
    dev.writes = [];
    tm.setSpeed(2);
    let kmh = 4;
    for (let i = 0; i < 10; i++) { kmh = Math.max(1, kmh - 0.1); dev.speed(kmh); await tick(1500); }
    expect(setSpeeds(dev)).toEqual([]);
  });

  it('0f while the wait after a stop already runs starts no window (the echo after every stop of the app)', async () => {
    const { tm, dev } = await rig({ speedLimit: 6 });
    dev.speed(5);
    tm.setSpeed(5);
    await tick(10_000);
    const stopping = tm.stop();
    await tick(1000);
    await stopping;
    dev.writes = [];
    dev.trainingStatus(0x0f);
    tm.setSpeed(2);
    let kmh = 4;
    for (let i = 0; i < 12; i++) { kmh = Math.max(1, kmh - 0.1); dev.speed(kmh); await tick(1500); }
    expect(setSpeeds(dev)).toEqual([]);
  });
});

describe('a raw Set Speed keeps the step and the interval of the ramp (promise 2)', () => {
  const setSpeeds = (dev: FakeTreadmill) => dev.writes.filter(w => w.startsWith('02'));
  /** Time passes for the clock of the library and for its timers */
  const tick = async (ms: number) => { clock += ms; await vi.advanceTimersByTimeAsync(ms); };
  const RAW_3_5 = [0x02, 0x5e, 0x01];

  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  /** A belt that runs at 3.0, the speed sent last, for a while */
  async function running() {
    const r = await rig({ speedLimit: 6 });
    r.dev.speed(3);
    r.tm.setSpeed(3);
    await tick(0);
    await tick(10_000);
    r.dev.speed(3);
    expect(setSpeeds(r.dev)).toEqual(['02 2c 01']);
    r.dev.writes = [];
    return r;
  }

  it('one whose write failed is forgotten: the next step starts from the speed the belt got (3.0 → 3.5, not 4.0)', async () => {
    const { tm, dev } = await running();
    dev.writeImpl = async () => { throw new Error('radio'); };
    expect(await tm.sendRaw(RAW_3_5)).toEqual({ action: 'sent', ok: false });
    dev.writeImpl = async () => {};
    expect(tm.state.lastCommand?.kmh).toBe(3);
    tm.setSpeed(5);
    await tick(1600);
    expect(setSpeeds(dev)[0]).toBe('02 5e 01');
  });

  it('the interval counts from when it was written: a slow write does not bring the next step along with it', async () => {
    const { tm, dev } = await running();
    dev.writeImpl = data => (data[1] === 0x5e ? new Promise(r => setTimeout(r, 3000)) : Promise.resolve());
    const raw = tm.sendRaw(RAW_3_5);
    tm.setSpeed(5);
    await tick(3000);
    expect(await raw).toEqual({ action: 'sent', ok: true });
    await tick(1400);
    expect(setSpeeds(dev)).toEqual(['02 5e 01']);
    await tick(200);
    expect(setSpeeds(dev)).toEqual(['02 5e 01', '02 90 01']); // 4.0
  });

  it('a second one while the first is still being written is too soon, however long that takes', async () => {
    const { tm, dev } = await running();
    dev.writeImpl = () => new Promise(r => setTimeout(r, 3000));
    const first = tm.sendRaw(RAW_3_5);
    await tick(2000);
    expect(await tm.sendRaw([0x02, 0x90, 0x01])).toMatchObject({ action: 'blocked', reason: { code: 'console-too-soon' } });
    await tick(1000);
    expect(await first).toEqual({ action: 'sent', ok: true });
  });

  it('one that waits in the queue is withdrawn when the limit is lowered below it (promise 1)', async () => {
    const { tm, dev } = await running();
    dev.writeImpl = data => (data[0] === 0x03 ? new Promise(r => setTimeout(r, 1000)) : Promise.resolve());
    const incline = tm.setIncline(2);
    const raw = tm.sendRaw(RAW_3_5);
    tm.setLimits({ speedLimit: 3.2 });
    await tick(1000);
    expect(await incline).toBe(true);
    expect(await raw).toEqual({ action: 'sent', ok: false });
    await tick(5000);
    expect(setSpeeds(dev)).toEqual([]); // nor the limit 3.2: the belt runs at 3.0, nobody asked for more
  });

  it('one that fails while the limit is lowered below it does not make the limit the target either', async () => {
    const { tm, dev } = await running();
    dev.writeImpl = data => (data[1] === 0x5e ? new Promise((_, reject) => setTimeout(() => reject(new Error('radio')), 1000)) : Promise.resolve());
    const raw = tm.sendRaw(RAW_3_5);
    await tick(0);
    tm.setLimits({ speedLimit: 3.2 });
    await tick(1000);
    expect(await raw).toEqual({ action: 'sent', ok: false });
    await tick(5000);
    expect(setSpeeds(dev)).toEqual([]);
    expect(tm.state.target).toBe(null);
  });

  it('one that was written while the limit was lowered below it: the limit follows after the interval', async () => {
    const { tm, dev } = await running();
    dev.writeImpl = data => (data[1] === 0x5e ? new Promise(r => setTimeout(r, 1000)) : Promise.resolve());
    const raw = tm.sendRaw(RAW_3_5);
    await tick(0);
    tm.setLimits({ speedLimit: 3.2 });
    await tick(1000);
    expect(await raw).toEqual({ action: 'sent', ok: true });
    await tick(1600);
    expect(setSpeeds(dev)).toEqual(['02 5e 01', '02 40 01']);
  });

  it('one while a step of the ramp is still being written is too soon', async () => {
    const { tm, dev } = await running();
    dev.writeImpl = () => new Promise(r => setTimeout(r, 3000));
    tm.setSpeed(3.5);
    await tick(2000);
    expect(await tm.sendRaw([0x02, 0x90, 0x01])).toMatchObject({ action: 'blocked', reason: { code: 'console-too-soon' } });
  });
});

describe('a raw Set Speed that waits in the queue', () => {
  it('is withdrawn when the treadmill reports a stop, like a step of the ramp (promise 7)', async () => {
    const { tm, dev } = await rig();
    let free!: () => void;
    dev.writeImpl = data => (data[0] === 0x03 ? new Promise(r => { free = r; }) : Promise.resolve());
    const incline = tm.setIncline(2);
    const raw = tm.sendRaw([0x02, 0x96, 0x00]);
    dev.machineStatus(0x02, 0x01);
    free();
    expect(await incline).toBe(true);
    expect(await raw).toEqual({ action: 'sent', ok: false });
    expect(dev.writes).toEqual(['03 14 00']);
  });
});

describe('a raw Start is a start under way', () => {
  it('the belt counts as starting and Start is locked during the countdown', async () => {
    const { tm, dev } = await rig();
    dev.speed(0);
    await tm.sendRaw([0x07], { confirmed: true });
    expect(tm.state.belt).toBe('starting');
    expect(tm.state.controls.start).toBe(false);
  });

  it('one that did not go out is none', async () => {
    const { tm, dev } = await rig();
    dev.speed(0);
    dev.writeImpl = async () => { throw new Error('radio'); };
    expect(await tm.sendRaw([0x07], { confirmed: true })).toEqual({ action: 'sent', ok: false });
    expect(tm.state.belt).toBe('standing');
    expect(tm.state.controls.start).toBe(true);
  });
});

describe('a limit lowered while the belt coasts down asks for no speed', () => {
  const setSpeeds = (dev: FakeTreadmill) => dev.writes.filter(w => w.startsWith('02'));
  const tick = async (ms: number) => { clock += ms; await vi.advanceTimersByTimeAsync(ms); };

  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  /** Stopped from 5.0, still reported at 4.8 */
  async function stopped() {
    const r = await rig({ speedLimit: 6 });
    r.dev.speed(5);
    r.tm.setSpeed(5);
    await tick(10_000);
    await r.tm.stop();
    r.dev.speed(4.8);
    r.dev.writes = [];
    return r;
  }
  const report = async (dev: FakeTreadmill, speeds: number[]) => { for (const kmh of speeds) { dev.speed(kmh); await tick(1000); } };

  it('a belt started on the treadmill afterwards is not ramped up to the limit', async () => {
    const { tm, dev } = await stopped();
    tm.setLimits({ speedLimit: 4 });
    expect(tm.state.target).toBe(null);
    await report(dev, [4, 3, 2, 1, 0, 0, 0]);
    dev.machineStatus(0x04);
    await report(dev, [1, 1, 1, 1, 1, 1, 1, 1]);
    expect(setSpeeds(dev)).toEqual([]);
  });

  it('a slower speed that is held stays the target', async () => {
    const { tm, dev } = await stopped();
    tm.setSpeed(2);
    dev.speed(4.8);
    tm.setLimits({ speedLimit: 4 });
    expect(tm.state.target).toBe(2);
  });

  it('a belt that runs up again above the limit still gets the limit, in one command', async () => {
    const { tm, dev } = await stopped();
    tm.setLimits({ speedLimit: 3 });
    await report(dev, [3.5, 4, 4.5]);
    expect(setSpeeds(dev)).toEqual([]);
    await report(dev, [5]);
    expect(setSpeeds(dev)).toEqual(['02 2c 01']);
  });

  it('a belt that runs up again from below the limit gets it once two readings show it above', async () => {
    const { tm, dev } = await stopped();
    tm.setLimits({ speedLimit: 3 });
    await report(dev, [1, 1.5, 2, 2.5, 5, 2.5, 3]); // the wait ends at the first 2.5; one 5 alone shows nothing
    expect(setSpeeds(dev)).toEqual([]);
    await report(dev, [3.5, 4, 4.5, 5, 5]);
    expect(setSpeeds(dev)).toEqual(['02 2c 01']);
  });

  it('another setting changed before the belt is above the limit does not make it forgotten', async () => {
    const { tm, dev } = await stopped();
    tm.setLimits({ speedLimit: 3 });
    await report(dev, [1, 1.5, 2, 2.5]);
    tm.setLimits({ maxStep: 0.5 });
    await report(dev, [3, 3.5, 4, 4.5, 5]);
    expect(setSpeeds(dev)).toEqual(['02 2c 01']);
  });

  it('a belt that came to a stand again after it ran below the limit is done with it', async () => {
    const { tm, dev } = await stopped();
    tm.setLimits({ speedLimit: 4 });
    await report(dev, [1, 1.5, 2, 2.5, 2, 1, 0, 0, 0, 5, 5, 5]);
    expect(setSpeeds(dev)).toEqual([]);
  });

  it('a Start that went out is done with it: a new run', async () => {
    const { tm, dev } = await stopped();
    tm.setLimits({ speedLimit: 4 });
    dev.speed(0.2);
    await tm.sendRaw([0x07], { confirmed: true });
    dev.writes = [];
    await report(dev, [1, 5, 5, 5]); // made faster on the treadmill, not lowered since
    expect(setSpeeds(dev)).toEqual([]);
  });

  it('the treadmill reporting the stop later does not make the limit forgotten', async () => {
    const { tm, dev } = await stopped();
    tm.setLimits({ speedLimit: 3 });
    dev.machineStatus(0x02, 0x01);
    await report(dev, [3.5, 4, 4.5, 5]);
    expect(setSpeeds(dev)).toEqual(['02 2c 01']);
  });

  it('nor does it matter whether the belt was reported since the stop when the limit was lowered', async () => {
    const { tm, dev } = await rig({ speedLimit: 6 });
    dev.speed(5);
    tm.setSpeed(5);
    await tick(10_000);
    await tm.stop();
    dev.writes = [];
    tm.setLimits({ speedLimit: 3 });
    await report(dev, [3.5, 4, 4.5, 5]);
    expect(setSpeeds(dev)).toEqual(['02 2c 01']);
  });

  it('a limit that was not lowered in the wait is not sent to a belt that runs again above it', async () => {
    const { tm, dev } = await stopped();
    tm.setLimits({ speedLimit: 4 });
    await report(dev, [4, 2, 0, 0, 0]); // it stood: the lowered limit is done with
    await tm.stop();
    dev.writes = [];
    await report(dev, [3.5, 4, 4.5, 5, 5, 5]);
    expect(setSpeeds(dev)).toEqual([]);
  });

  it('a slower speed held meanwhile is where such a belt goes, not the limit', async () => {
    const { tm, dev } = await stopped();
    tm.setSpeed(2);
    tm.setLimits({ speedLimit: 3 });
    await report(dev, [3.5, 4, 4.5, 5]);
    expect(setSpeeds(dev)).toEqual(['02 2c 01']); // the limit first, in one command
    expect(tm.state.target).toBe(2);
  });

  it('one that runs up again below the limit gets nothing', async () => {
    const { tm, dev } = await stopped();
    tm.setLimits({ speedLimit: 4 });
    await report(dev, [1, 1.5, 2, 2.5, 2.5, 2.5]);
    expect(setSpeeds(dev)).toEqual([]);
  });

  it('a wait that only a wrong hint (0f) started: the lowered limit goes out when it ends (HINT_WINDOW_MS)', async () => {
    const { tm, dev } = await rig({ speedLimit: 6 });
    dev.speed(5);
    tm.setSpeed(5);
    await tick(10_000);
    dev.writes = [];
    dev.trainingStatus(0x0f);
    dev.speed(5);
    tm.setLimits({ speedLimit: 3 });
    await report(dev, [5, 5, 5, 5, 5, 5, 5, 5, 5]);
    expect(setSpeeds(dev)).toEqual([]);
    dev.speed(5);
    await tick(1000);
    expect(setSpeeds(dev)).toEqual(['02 2c 01']);
  });
});

describe('a limit lowered while the belt ramps down', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('goes out in one command, and the slower speed asked for stays the target', async () => {
    const tick = async (ms: number) => { clock += ms; await vi.advanceTimersByTimeAsync(ms); };
    const { tm, dev } = await rig({ speedLimit: 6 });
    dev.speed(5);
    tm.setSpeed(5);
    await tick(0);
    await tick(10_000);
    dev.speed(5);
    dev.writes = [];
    tm.setSpeed(2);
    await tick(0);
    tm.setLimits({ speedLimit: 3 });
    expect(tm.state.target).toBe(2);
    for (let i = 0; i < 6; i++) await tick(1500);
    expect(dev.writes).toEqual(['02 c2 01', '02 2c 01', '02 fa 00', '02 c8 00']); // 4.5, then 3.0 (the limit), 2.5, 2.0
  });
});
