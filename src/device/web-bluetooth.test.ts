import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildTreadmillData, CH, dataView, FTMS_SERVICE, hex } from '../protocol/ftms.ts';
import { createTreadmill } from './treadmill.ts';
import { WebBluetoothAdapter } from './web-bluetooth.ts';

// What the browser gives the adapter (navigator.bluetooth), as far as the adapter uses it. What a real browser and a real
// treadmill do beyond it, above all with gatt.disconnect() during a pending gatt.connect(), only they can show.

/** A GATT characteristic; everything done to it goes into the log of its device */
class FakeCharacteristic extends EventTarget {
  value: DataView | null = null;
  listeners = 0;
  /** Missing in older browsers. Not an arrow function: like the real one it fails when it is called without its characteristic */
  writeValueWithResponse: ((this: FakeCharacteristic, data: ArrayBuffer) => Promise<void>) | undefined = async function (this: FakeCharacteristic, data) {
    this.reach(`write ${hex(new Uint8Array(data))}`);
  };
  constructor(readonly uuid: number, private readonly reach: (what: string) => void) { super(); }

  override addEventListener(...args: Parameters<EventTarget['addEventListener']>) { this.listeners++; super.addEventListener(...args); }
  override removeEventListener(...args: Parameters<EventTarget['removeEventListener']>) { this.listeners--; super.removeEventListener(...args); }
  async writeValue(data: ArrayBuffer) { this.reach(`old write ${hex(new Uint8Array(data))}`); }
  async readValue() { this.reach(`read ${this.uuid.toString(16)}`); return dataView([1, 2]); }
  async startNotifications() { this.reach(`notify ${this.uuid.toString(16)}`); }
  /** The device sends a value */
  send(...bytes: number[]) { this.value = dataView(bytes); this.dispatchEvent(new Event('characteristicvaluechanged')); }
}

/** A device with the FTMS service and the characteristics given */
class FakeBluetoothDevice extends EventTarget {
  name: string | undefined = 'FAKE';
  readonly log: string[] = [];
  /** Listeners for the end of the connection (the same one added twice is one, as in the browser) */
  private readonly watching = new Set<unknown>();
  get watchers() { return this.watching.size; }
  readonly chars = new Map<number, FakeCharacteristic>();
  /** Lookups that fail before one succeeds */
  failServices = 0;
  failCharacteristics = 0;
  gatt: { connected: boolean; connect(): Promise<unknown>; disconnect(): void } | undefined;

  constructor(uuids: readonly number[] = [CH.control, CH.treadmillData]) {
    super();
    // Everything on the device fails once the connection is gone, as the specification says
    const reach = (what: string) => {
      if (!gatt.connected) throw new Error('NetworkError');
      this.log.push(what);
    };
    for (const uuid of uuids) this.chars.set(uuid, new FakeCharacteristic(uuid, reach));
    const service = {
      getCharacteristic: async (uuid: number) => {
        reach(`characteristic ${uuid.toString(16)}`);
        const c = this.chars.get(uuid);
        if (!c || this.failCharacteristics-- > 0) throw new Error('NotFoundError');
        return c;
      },
    };
    const gatt = {
      connected: false,
      connect: async () => { this.log.push('connect'); gatt.connected = true; return gatt; },
      disconnect: () => { if (gatt.connected) this.lose(); },
      getPrimaryService: async (uuid: number) => {
        reach(`service ${uuid.toString(16)}`);
        if (uuid !== FTMS_SERVICE || this.failServices-- > 0) throw new Error('NotFoundError');
        return service;
      },
    };
    this.gatt = gatt;
  }

  override addEventListener(...args: Parameters<EventTarget['addEventListener']>) { this.watching.add(args[1]); super.addEventListener(...args); }
  override removeEventListener(...args: Parameters<EventTarget['removeEventListener']>) { this.watching.delete(args[1]); super.removeEventListener(...args); }
  char(uuid: number) { return this.chars.get(uuid)!; }
  /** The connection ends, from whichever side */
  lose() { this.gatt!.connected = false; this.dispatchEvent(new Event('gattserverdisconnected')); }
}

const browser = (bluetooth: object | undefined) => vi.stubGlobal('navigator', { bluetooth });
/** A browser whose picker gives this device, and the options the picker was opened with */
function picker(dev: FakeBluetoothDevice) {
  const requestDevice = vi.fn(async (_options: unknown) => dev);
  browser({ requestDevice });
  return requestDevice;
}
async function connected(dev = new FakeBluetoothDevice()) {
  picker(dev);
  const device = await new WebBluetoothAdapter().requestDevice([]);
  await device.connect();
  dev.log.length = 0;
  return { dev, device };
}

afterEach(() => { vi.unstubAllGlobals(); });

describe('availability', () => {
  const available = () => new WebBluetoothAdapter().availability();

  it('no Web Bluetooth (Firefox, Safari, Node): no-api', async () => {
    browser(undefined);
    expect(await available()).toEqual({ ok: false, reason: 'no-api' });
    vi.stubGlobal('navigator', undefined);
    expect(await available()).toEqual({ ok: false, reason: 'no-api' });
  });

  it('no Bluetooth in the computer: no-adapter', async () => {
    browser({ getAvailability: async () => false });
    expect(await available()).toEqual({ ok: false, reason: 'no-adapter' });
  });

  it('available, and also when the browser cannot say or fails to: when in doubt, try', async () => {
    browser({ getAvailability: async () => true });
    expect(await available()).toEqual({ ok: true });
    browser({});
    expect(await available()).toEqual({ ok: true });
    browser({ getAvailability: async () => { throw new Error('not allowed'); } });
    expect(await available()).toEqual({ ok: true });
  });
});

describe('choosing a device', () => {
  it('shows every device and asks for the services it will use, without which the browser blocks them', async () => {
    const requestDevice = picker(new FakeBluetoothDevice());
    const device = await new WebBluetoothAdapter().requestDevice([0x1826, 0x180d]);
    expect(requestDevice).toHaveBeenCalledExactlyOnceWith({ acceptAllDevices: true, optionalServices: [0x1826, 0x180d] });
    expect(device.name).toBe('FAKE');
    expect(device.connected).toBe(false);
  });

  it('a closed picker is the error of the browser', async () => {
    const closed = new Error('NotFoundError');
    browser({ requestDevice: async () => { throw closed; } });
    await expect(new WebBluetoothAdapter().requestDevice([])).rejects.toBe(closed);
  });
});

describe('the connection', () => {
  it('a device without GATT cannot be connected to: no-gatt', async () => {
    const dev = new FakeBluetoothDevice();
    dev.gatt = undefined;
    picker(dev);
    const device = await new WebBluetoothAdapter().requestDevice([]);
    await expect(device.connect()).rejects.toMatchObject({ code: 'no-gatt' });
    expect(device.connected).toBe(false);
    expect(() => device.disconnect()).not.toThrow();
  });

  it('nothing is read or written before it is made: not-connected', async () => {
    picker(new FakeBluetoothDevice());
    const device = await new WebBluetoothAdapter().requestDevice([]);
    await expect(device.write(FTMS_SERVICE, CH.control, new Uint8Array([0]))).rejects.toMatchObject({ code: 'not-connected' });
  });

  it.each(['lose', 'disconnect'] as const)('its end is told exactly once (%s)', async how => {
    const { dev, device } = await connected();
    const gone = vi.fn();
    device.onDisconnected(gone);
    if (how === 'lose') dev.lose(); else device.disconnect();
    expect(gone).toHaveBeenCalledOnce();
    expect(device.connected).toBe(false);
    dev.lose(); // the browser keeps the device: a later connection of someone else's ends
    expect(gone).toHaveBeenCalledOnce();
  });

  it('each connection of the same device tells its own end', async () => {
    const { dev, device } = await connected();
    const gone = vi.fn();
    device.onDisconnected(gone);
    dev.lose();
    await device.connect();
    dev.lose();
    expect(gone).toHaveBeenCalledTimes(2);
  });

  it('an attempt that failed leaves nothing on the device: the end of a later connection is not its own', async () => {
    const dev = new FakeBluetoothDevice();
    picker(dev);
    const connect = dev.gatt!.connect;
    dev.gatt!.connect = async () => { throw new Error('NetworkError'); };
    const failed = await new WebBluetoothAdapter().requestDevice([]);
    const gone = vi.fn();
    failed.onDisconnected(gone);
    await expect(failed.connect()).rejects.toThrow('NetworkError');
    expect(dev.watchers).toBe(0);
    dev.gatt!.connect = connect;
    await (await new WebBluetoothAdapter().requestDevice([])).connect();
    dev.lose();
    expect(gone).not.toHaveBeenCalled();
  });

  // Each attempt is let go by its number; true: it succeeds
  it.each([
    ['the first fails, then the second succeeds', [[0, false], [1, true]]],
    ['the second succeeds, then the first fails', [[1, true], [0, false]]],
    ['the second fails, then the first succeeds', [[1, false], [0, true]]],
    ['the first succeeds, then the second fails', [[0, true], [1, false]]],
    ['both succeed', [[0, true], [1, true]]],
  ] as const)('two attempts at once on the same device, %s: the end is told once', async (_name, order) => {
    const dev = new FakeBluetoothDevice();
    picker(dev);
    const settle: ((ok: boolean) => void)[] = [];
    const gatt = dev.gatt!;
    gatt.connect = () => new Promise((resolve, reject) => {
      settle.push(ok => { if (ok) { gatt.connected = true; resolve(gatt); } else reject(new Error('AbortError')); });
    });
    const device = await new WebBluetoothAdapter().requestDevice([]);
    const gone = vi.fn();
    device.onDisconnected(gone);
    const attempts = [device.connect(), device.connect()].map(p => p.then(() => true, () => false));
    for (const [i, ok] of order) { settle[i]!(ok); expect(await attempts[i]).toBe(ok); }
    expect(device.connected).toBe(true);
    dev.lose();
    expect(gone).toHaveBeenCalledOnce();
    expect(dev.watchers).toBe(0);
  });

  it('after its end no listener is left on a characteristic: a value that still comes is told to nobody', async () => {
    const { dev, device } = await connected();
    const cb = vi.fn();
    await device.subscribe(FTMS_SERVICE, CH.treadmillData, cb);
    expect(dev.char(CH.treadmillData).listeners).toBe(1);
    dev.lose();
    expect(dev.char(CH.treadmillData).listeners).toBe(0);
    dev.char(CH.treadmillData).send(1);
    expect(cb).not.toHaveBeenCalled();
  });
});

describe('characteristics', () => {
  it('are looked up once, also when two commands ask at the same time', async () => {
    const { dev, device } = await connected();
    await Promise.all([device.read(FTMS_SERVICE, CH.control), device.write(FTMS_SERVICE, CH.control, new Uint8Array([7]))]);
    await device.read(FTMS_SERVICE, CH.treadmillData);
    expect(dev.log.filter(l => l.startsWith('service') || l.startsWith('characteristic')))
      .toEqual(['service 1826', 'characteristic 2ad9', 'characteristic 2acd']);
  });

  it.each(['failServices', 'failCharacteristics'] as const)('a lookup that failed is tried again the next time (%s)', async what => {
    const { dev, device } = await connected();
    dev[what] = 1;
    await expect(device.read(FTMS_SERVICE, CH.control)).rejects.toThrow('NotFoundError');
    expect(hex(await device.read(FTMS_SERVICE, CH.control))).toBe('01 02');
  });

  it('are looked up again after a new connection: the old ones are dead', async () => {
    const { dev, device } = await connected();
    await device.read(FTMS_SERVICE, CH.control);
    dev.lose();
    await device.connect();
    dev.log.length = 0;
    await device.read(FTMS_SERVICE, CH.control);
    expect(dev.log).toEqual(['service 1826', 'characteristic 2ad9', 'read 2ad9']);
  });
});

describe('notifications', () => {
  it('the listener is there before they are enabled, so the first value is not missed', async () => {
    const { dev, device } = await connected();
    const c = dev.char(CH.treadmillData);
    c.startNotifications = async () => { c.send(9); };
    const got: string[] = [];
    await device.subscribe(FTMS_SERVICE, CH.treadmillData, dv => got.push(hex(dv)));
    expect(got).toEqual(['09']);
    c.send(1, 2);
    expect(got).toEqual(['09', '01 02']);
  });

  it('are enabled, and an event without a value is ignored', async () => {
    const { dev, device } = await connected();
    const cb = vi.fn();
    await device.subscribe(FTMS_SERVICE, CH.treadmillData, cb);
    expect(dev.log).toContain('notify 2acd');
    dev.char(CH.treadmillData).dispatchEvent(new Event('characteristicvaluechanged'));
    expect(cb).not.toHaveBeenCalled();
  });

  it('that cannot be enabled fail the subscription', async () => {
    const { dev, device } = await connected();
    dev.char(CH.treadmillData).startNotifications = async () => { throw new Error('NotSupportedError'); };
    await expect(device.subscribe(FTMS_SERVICE, CH.treadmillData, () => {})).rejects.toThrow('NotSupportedError');
  });
});

describe('writing', () => {
  it('goes out with response, so a command that did not arrive is known', async () => {
    const { dev, device } = await connected();
    await device.write(FTMS_SERVICE, CH.control, new Uint8Array([0x08, 0x01]));
    expect(dev.log.at(-1)).toBe('write 08 01');
  });

  it('an older browser without writeValueWithResponse gets writeValue', async () => {
    const { dev, device } = await connected();
    dev.char(CH.control).writeValueWithResponse = undefined;
    await device.write(FTMS_SERVICE, CH.control, new Uint8Array([0x08, 0x01]));
    expect(dev.log.at(-1)).toBe('old write 08 01');
  });

  it('sends exactly the bytes given, not the buffer they are part of', async () => {
    const { dev, device } = await connected();
    await device.write(FTMS_SERVICE, CH.control, new Uint8Array([0xff, 0x08, 0x01, 0xff]).subarray(1, 3));
    expect(dev.log.at(-1)).toBe('write 08 01');
  });

  it.each(['with response', 'in an older browser'])('a write that fails is not swallowed (%s)', async how => {
    const { dev, device } = await connected();
    const fail = async () => { throw new Error('GATT operation failed'); };
    const c = dev.char(CH.control);
    c.writeValueWithResponse = how === 'with response' ? fail : undefined;
    if (how !== 'with response') c.writeValue = fail;
    await expect(device.write(FTMS_SERVICE, CH.control, new Uint8Array([0x08, 0x01]))).rejects.toThrow('GATT operation failed');
  });

  it('a write after the connection was lost fails', async () => {
    const { dev, device } = await connected();
    await device.write(FTMS_SERVICE, CH.control, new Uint8Array([0x00]));
    dev.lose();
    await expect(device.write(FTMS_SERVICE, CH.control, new Uint8Array([0x08, 0x01]))).rejects.toThrow();
    expect(dev.log).not.toContain('write 08 01');
  });
});

describe('a treadmill through this adapter', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('connects, reads the speed and stops the belt; a lost connection is told once', async () => {
    const dev = new FakeBluetoothDevice();
    picker(dev);
    const tm = createTreadmill();
    const gone = vi.fn();
    tm.on('disconnected', gone);
    const info = await tm.connect(new WebBluetoothAdapter());
    expect(info).toMatchObject({ deviceName: 'FAKE', hasHeartRate: false });
    dev.char(CH.treadmillData).send(...buildTreadmillData({ speed: 3 }));
    expect(tm.state.lastMeasured).toBe(3);
    expect(await tm.stop()).toBe(true);
    expect(dev.log.filter(l => l.startsWith('write'))).toEqual(['write 00', 'write 08 01']);
    dev.lose();
    expect(gone).toHaveBeenCalledExactlyOnceWith({ wasRunning: true });
    expect(tm.state.connected).toBe(false);
  });

  it('a Stop whose first write fails is sent again', async () => {
    const dev = new FakeBluetoothDevice();
    picker(dev);
    const tm = createTreadmill();
    await tm.connect(new WebBluetoothAdapter());
    const c = dev.char(CH.control);
    const write = c.writeValueWithResponse!;
    c.writeValueWithResponse = vi.fn(write).mockRejectedValueOnce(new Error('GATT operation already in progress'));
    const stopping = tm.stop();
    await vi.advanceTimersByTimeAsync(1000);
    expect(await stopping).toBe(true);
    expect(c.writeValueWithResponse).toHaveBeenCalledTimes(2);
    expect(dev.log.at(-1)).toBe('write 08 01');
  });

  it('the connection is lost while a Stop is written: stop() is false, the loss is told once, nothing is tried again', async () => {
    const dev = new FakeBluetoothDevice();
    picker(dev);
    const tm = createTreadmill();
    const gone = vi.fn();
    const stopFailed = vi.fn();
    tm.on('disconnected', gone);
    tm.on('stopFailed', stopFailed);
    await tm.connect(new WebBluetoothAdapter());
    const write = vi.fn(async () => { dev.lose(); throw new Error('NetworkError'); });
    dev.char(CH.control).writeValueWithResponse = write;
    const stopping = tm.stop();
    await vi.advanceTimersByTimeAsync(5000);
    expect(await stopping).toBe(false);
    expect(gone).toHaveBeenCalledOnce();
    expect(write).toHaveBeenCalledOnce();
    expect(stopFailed).not.toHaveBeenCalled(); // the lost connection is the alarm
  });

  it('after a lost connection the same device connects again: readings come and a Stop goes out', async () => {
    const dev = new FakeBluetoothDevice();
    picker(dev);
    const tm = createTreadmill();
    await tm.connect(new WebBluetoothAdapter());
    dev.lose();
    await tm.connect(new WebBluetoothAdapter());
    const data = vi.fn();
    tm.on('data', data);
    dev.char(CH.treadmillData).send(...buildTreadmillData({ speed: 2 }));
    expect(data).toHaveBeenCalledOnce();
    expect(await tm.stop()).toBe(true);
    expect(dev.log.at(-1)).toBe('write 08 01');
  });

  it('a connection lost between two subscriptions: not-connected, and nothing listens any more', async () => {
    const dev = new FakeBluetoothDevice();
    picker(dev);
    dev.char(CH.treadmillData).startNotifications = async () => { dev.lose(); throw new Error('NetworkError'); };
    const tm = createTreadmill();
    await expect(tm.connect(new WebBluetoothAdapter())).rejects.toMatchObject({ code: 'not-connected' });
    expect([...dev.chars.values()].map(c => c.listeners)).toEqual([0, 0]);
    expect(dev.watchers).toBe(0);
  });

  it('a stop the treadmill reports ends the run', async () => {
    const dev = new FakeBluetoothDevice([CH.control, CH.treadmillData, CH.machineStatus]);
    picker(dev);
    const tm = createTreadmill();
    const ended = vi.fn();
    tm.on('ended', ended);
    await tm.connect(new WebBluetoothAdapter());
    dev.char(CH.machineStatus).send(0x02, 0x01);
    expect(ended).toHaveBeenCalledExactlyOnceWith({ reason: 'machine-stopped' });
  });

  it('connects again to the same device after an attempt that failed; the end of that connection is told once', async () => {
    const dev = new FakeBluetoothDevice();
    picker(dev);
    const tm = createTreadmill();
    const gone = vi.fn();
    tm.on('disconnected', gone);
    const connect = dev.gatt!.connect;
    dev.gatt!.connect = async () => { throw new Error('NetworkError'); };
    await expect(tm.connect(new WebBluetoothAdapter())).rejects.toThrow('NetworkError');
    dev.gatt!.connect = connect;
    await tm.connect(new WebBluetoothAdapter());
    expect(tm.state.connected).toBe(true);
    dev.lose();
    expect(gone).toHaveBeenCalledOnce();
  });

  it('disconnect() while the browser connects, which it answers with an AbortError: not-connected', async () => {
    const dev = new FakeBluetoothDevice();
    picker(dev);
    let abort!: (e: Error) => void;
    dev.gatt!.connect = () => new Promise((_, reject) => { abort = reject; });
    dev.gatt!.disconnect = () => { abort(new Error('AbortError')); };
    const tm = createTreadmill();
    const connecting = tm.connect(new WebBluetoothAdapter()).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(0);
    tm.disconnect();
    expect(await connecting).toMatchObject({ code: 'not-connected' });
    expect(tm.state.connected).toBe(false);
  });
});
