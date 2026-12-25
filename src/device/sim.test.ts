import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TreadmillClient, type TreadmillEvents } from './ble.ts';
import { RESULT } from '../protocol/codes.ts';
import type { Notice } from '../protocol/notice.ts';
import { cmdPause, cmdRequestControl, cmdSetInclination, cmdSetSpeed, cmdStart, cmdStop, CH, FTMS_SERVICE, OP, parseMachineStatus, parseTreadmillData, type ControlPointResponse, type TreadmillData } from '../protocol/ftms.ts';
import { inclineSupport } from '../safety/incline.ts';
import { SimulatorAdapter, SPAD500 } from './sim.ts';
import { createTreadmill } from '../index.ts';

function setup(opts = {}) {
  const sim = new SimulatorAdapter(opts);
  const notices: Notice[] = [];
  const responses: ControlPointResponse[] = [];
  const data: TreadmillData[] = [];
  const machine: string[] = [];
  const ev: TreadmillEvents = {
    log: vi.fn(),
    notice: n => notices.push(n),
    data: d => data.push(d),
    heartRate: vi.fn(),
    machineStatus: d => machine.push(parseMachineStatus(d)?.kind ?? '?'),
    trainingStatus: vi.fn(),
    controlResponse: r => responses.push(r),
    disconnected: vi.fn(),
  };
  const client = new TreadmillClient(sim, ev);
  return { sim, client, notices, responses, data, machine, ev, last: () => data.at(-1)! };
}

describe('Simulator + TreadmillClient', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('connects like a real FTMS treadmill', async () => {
    const { client, notices } = setup();
    const p = client.connect();
    await vi.advanceTimersByTimeAsync(500);
    const info = await p;
    expect(info.speedRange).toEqual({ min: 1, max: 8, step: 0.1 });
    expect(info.inclRange).toEqual({ min: 0, max: 10, step: 1 });
    expect(info.features?.targetNames).toEqual(['Speed', 'Inclination']);
    expect(info.hasHeartRate).toBe(false);
    expect(notices).toContainEqual({ code: 'device-info', field: 'manufacturer', value: 'Walkflow' });
  });

  it('tells that it can set the incline, as the app asks the treadmill before it shows the controls', async () => {
    const { client } = setup();
    const p = client.connect();
    await vi.advanceTimersByTimeAsync(500);
    const info = await p;
    expect(inclineSupport(info.features, info.inclRange)).toEqual({ settable: true, reported: true });
  });

  it('can be a treadmill without incline: no feature, no range, nothing in the data, Set Inclination refused', async () => {
    const { client, responses, last } = setup({ incline: false });
    const p = client.connect();
    await vi.advanceTimersByTimeAsync(500);
    const info = await p;
    expect(info.inclRange).toBeUndefined();
    expect(info.features?.targetNames).toEqual(['Speed']);
    expect(inclineSupport(info.features, info.inclRange)).toEqual({ settable: false, reported: false });
    void client.send(cmdRequestControl());
    void client.send(cmdStart());
    await vi.advanceTimersByTimeAsync(5000);
    expect(last().incl).toBeUndefined();
    void client.send(cmdSetInclination(2));
    await vi.advanceTimersByTimeAsync(500);
    expect(responses.some(r => r.requestOp === OP.SET_INCL && r.result !== RESULT.OK)).toBe(true);
  });

  it('without Request Control: not permitted', async () => {
    const { client, responses } = setup();
    const p = client.connect(); await vi.advanceTimersByTimeAsync(500); await p;
    void client.send(cmdStart());
    await vi.advanceTimersByTimeAsync(100);
    expect(responses).toContainEqual({ requestOp: OP.START, result: RESULT.CONTROL_NOT_PERMITTED });
  });

  it('start → countdown → minimum speed, then Set Speed, stop', async () => {
    const { client, sim, last, machine, responses } = setup();
    const p = client.connect(); await vi.advanceTimersByTimeAsync(500); await p;
    void client.send(cmdRequestControl());
    void client.send(cmdStart());
    await vi.advanceTimersByTimeAsync(2000);
    expect(sim.belt.state).toBe('countdown');
    expect(last().speed).toBe(0);
    await vi.advanceTimersByTimeAsync(3000);
    expect(last().speed).toBe(1);
    void client.send(cmdSetSpeed(3));
    await vi.advanceTimersByTimeAsync(3000);
    expect(last().speed).toBe(3);
    expect(last().dist).toBeGreaterThan(0);
    expect(responses).toContainEqual({ requestOp: OP.SET_SPEED, result: RESULT.OK });
    void client.send(cmdStop());
    await vi.advanceTimersByTimeAsync(3000);
    expect(last().speed).toBe(0);
    expect(machine).toEqual(['started', 'target-speed', 'stopped']);
  });

  it('Set Speed outside the range → invalid parameter', async () => {
    const { client, responses } = setup();
    const p = client.connect(); await vi.advanceTimersByTimeAsync(500); await p;
    void client.send(cmdRequestControl());
    void client.send(cmdSetSpeed(9));
    void client.send(cmdSetInclination(3));
    await vi.advanceTimersByTimeAsync(200);
    expect(responses).toContainEqual({ requestOp: OP.SET_SPEED, result: RESULT.INVALID_PARAMETER });
    expect(responses).toContainEqual({ requestOp: OP.SET_INCL, result: RESULT.OK });
  });

  it('pause keeps the distance, stop resets it on the next start', async () => {
    const { client, sim } = setup();
    const p = client.connect(); await vi.advanceTimersByTimeAsync(500); await p;
    void client.send(cmdRequestControl());
    void client.send(cmdStart());
    await vi.advanceTimersByTimeAsync(10_000);
    void client.send(cmdPause());
    await vi.advanceTimersByTimeAsync(2000);
    const d = sim.belt.dist;
    expect(sim.belt.state).toBe('paused');
    void client.send(cmdStart());
    await vi.advanceTimersByTimeAsync(5000);
    expect(sim.belt.dist).toBeGreaterThan(d);
    void client.send(cmdStop());
    await vi.advanceTimersByTimeAsync(2000);
    void client.send(cmdStart());
    await vi.advanceTimersByTimeAsync(100);
    expect(sim.belt.dist).toBe(0);
  });

  it('connection loss: the simulated belt keeps running', async () => {
    const { client, sim, ev } = setup();
    const p = client.connect(); await vi.advanceTimersByTimeAsync(500); await p;
    void client.send(cmdRequestControl());
    void client.send(cmdStart());
    void client.send(cmdSetSpeed(3));
    await vi.advanceTimersByTimeAsync(10_000);
    sim.simulateConnectionLoss();
    expect(ev.disconnected).toHaveBeenCalledTimes(1);
    expect(client.connected).toBe(false);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(sim.belt.speed).toBe(3);
    await expect(client.send(cmdStop())).resolves.toBe(false);
    sim.dispose();
  });

  it('safety key: the belt stops at once, Machine Status reports it', async () => {
    const { client, sim, machine } = setup();
    const p = client.connect(); await vi.advanceTimersByTimeAsync(500); await p;
    void client.send(cmdRequestControl());
    void client.send(cmdStart());
    await vi.advanceTimersByTimeAsync(6000);
    sim.pullSafetyKey();
    expect(sim.belt.speed).toBe(0);
    expect(machine.at(-1)).toBe('safety-key');
  });

  it('optionally with a heart rate service', async () => {
    const { client, ev } = setup({ heartRate: true });
    const p = client.connect(); await vi.advanceTimersByTimeAsync(500);
    expect((await p).hasHeartRate).toBe(true);
    await vi.advanceTimersByTimeAsync(1000);
    expect(ev.heartRate).toHaveBeenCalled();
  });
});

// The short check of walkflow's HARDWARE-TESTS.md, against a treadmill that behaves like the measured sPad 500: the library
// with every byte it writes recorded. What passes here still has to be seen once on the real one when the bytes change.

const STOP = [OP.STOP_PAUSE, 0x01];

async function rig(limit = 6) {
  const tm = createTreadmill({ speedLimit: limit, maxStep: 0.5 });
  const sim = new SimulatorAdapter(SPAD500);
  const writes: { at: number; bytes: number[] }[] = [];
  const trainingStatus: number[] = [];
  const requestDevice = sim.requestDevice.bind(sim);
  sim.requestDevice = async () => {
    const device = await requestDevice();
    const write = device.write.bind(device);
    device.write = (service, characteristic, data) => { writes.push({ at: Date.now(), bytes: [...data] }); return write(service, characteristic, data); };
    const subscribe = device.subscribe.bind(device);
    device.subscribe = (service, characteristic, cb) => subscribe(service, characteristic, dv => {
      if (service === FTMS_SERVICE && characteristic === CH.trainingStatus) trainingStatus.push(dv.getUint8(1));
      cb(dv);
    });
    return device;
  };
  const connecting = tm.connect(sim);
  await run(2000);
  await connecting;
  writes.length = 0;
  return { tm, sim, writes, trainingStatus };
}

const run = (ms: number) => vi.advanceTimersByTimeAsync(ms);
type Rig = Awaited<ReturnType<typeof rig>>;
const speeds = (r: Rig) => r.writes.filter(w => w.bytes[0] === OP.SET_SPEED).map(w => ({ at: w.at, kmh: (w.bytes[1]! | (w.bytes[2]! << 8)) / 100 }));

/** A command with its write: the fake clock has to move for it to be answered */
async function press(command: Promise<unknown>) {
  await run(100);
  await command;
}

async function start(r: Rig, kmh?: number) {
  if (kmh !== undefined) r.tm.setSpeed(kmh);
  const started = r.tm.start();
  await run(1000);
  await started;
}

describe('the short check on a simulated sPad 500', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('start: the lowest speed first, nothing faster during the countdown, then steps of at most 0.5 km/h', async () => {
    const r = await rig();
    await start(r, 3);
    await run(1000);
    expect(speeds(r).map(s => s.kmh)).toEqual([1]);
    await run(20_000);
    expect(speeds(r).map(s => s.kmh)).toEqual([1, 1.5, 2, 2.5, 3]);
    const at = speeds(r).slice(1).map(s => s.at);
    expect(at.slice(1).every((t, i) => t - at[i]! >= 1500)).toBe(true);
    expect(r.sim.belt.speed).toBe(3);
  });

  it('start after a faster run: the belt does not run up to the speed it remembers', async () => {
    const r = await rig();
    await start(r, 5);
    await run(30_000);
    await press(r.tm.stop());
    await run(15_000);
    r.writes.length = 0;
    r.tm.setSpeed(2);
    await start(r);
    await run(30_000);
    // The lowest speed goes out before Start, or the belt would set off for the 5 km/h it remembers
    expect(r.writes.map(w => w.bytes).slice(0, 3)).toEqual([[OP.REQUEST_CONTROL], [OP.SET_SPEED, 100, 0], [OP.START]]);
    expect(Math.max(...speeds(r).map(s => s.kmh))).toBe(2);
    expect(r.sim.belt.speed).toBe(2);
  });

  it('stop during the ramp: the Stop goes out at once and no speed follows, also while the status is late', async () => {
    const r = await rig();
    await start(r, 6);
    await run(5000);
    const before = r.writes.length;
    await press(r.tm.stop());
    await run(20_000);
    expect(r.writes[before]!.bytes).toEqual(STOP);
    expect(r.writes.slice(before).some(w => w.bytes[0] === OP.SET_SPEED || w.bytes[0] === OP.START)).toBe(false);
    expect(r.sim.belt.speed).toBe(0);
  });

  // Known fault: the library takes a 0f without a stop report as over after 10 s, and from 6 km/h the belt needs longer
  it.fails('stop at the treadmill from 6 km/h, then a lower speed: nothing is sent while the belt still slows down (ftms-treadmill#62)', async () => {
    const r = await rig();
    await start(r, 6);
    await run(30_000);
    expect(r.sim.belt.speed).toBe(6);
    r.sim.belt.stop('stop');
    await run(1000);
    r.tm.setSpeed(4);
    const whileMoving: number[][] = [];
    for (let i = 0, seen = r.writes.length; i < 150; i++, seen = r.writes.length) {
      await run(100);
      if (r.sim.belt.speed > 0) whileMoving.push(...r.writes.slice(seen).map(w => w.bytes).filter(b => b[0] === OP.SET_SPEED));
    }
    expect(whileMoving).toEqual([]);
  });

  it('pause, then start: back to the speed before in steps, from the lowest one', async () => {
    const r = await rig();
    await start(r, 3);
    await run(30_000);
    await press(r.tm.pause());
    await run(15_000);
    r.writes.length = 0;
    await start(r);
    await run(30_000);
    expect(speeds(r).map(s => s.kmh)).toEqual([1, 1.5, 2, 2.5, 3]);
  });

  it('limit: nothing above it is ever sent', async () => {
    const r = await rig(4);
    await start(r, 8);
    await run(40_000);
    r.tm.setSpeed(8);
    await run(10_000);
    expect(Math.max(...speeds(r).map(s => s.kmh))).toBe(4);
    expect(r.sim.belt.speed).toBe(4);
  });

  it('stop at the treadmill during the ramp: known at once from 0f, and nothing starts the belt again', async () => {
    const r = await rig();
    await start(r, 6);
    await run(5000);
    const before = r.writes.length;
    r.sim.belt.stop('stop');
    await run(30_000);
    expect(r.trainingStatus).toContain(0x0f);
    expect(r.writes.slice(before).some(w => w.bytes[0] === OP.SET_SPEED || w.bytes[0] === OP.START)).toBe(false);
    expect(r.sim.belt.speed).toBe(0);
  });
});

describe('SPAD500, the measured behaviour', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('reports a stop only once the belt stands, and the start speed during the countdown', async () => {
    const sim = new SimulatorAdapter(SPAD500);
    const machine: number[] = [];
    const data: number[] = [];
    const device = await sim.requestDevice();
    const connecting = device.connect();
    await run(500);
    await connecting;
    await device.subscribe(FTMS_SERVICE, CH.machineStatus, dv => machine.push(dv.getUint8(0)));
    await device.subscribe(FTMS_SERVICE, CH.treadmillData, dv => data.push(parseTreadmillData(dv).speed ?? -1));
    sim.belt.start();
    await run(1000);
    expect(data.at(-1)).toBe(1);
    await run(3000);
    sim.belt.setTarget(3);
    await run(10_000);
    sim.belt.stop('stop');
    await run(5500);
    expect(machine).toEqual([0x04]);
    await run(1000);
    expect(machine).toEqual([0x04, 0x02]);
    expect(sim.belt.speed).toBe(0);
    sim.dispose();
  });

  async function listen() {
    const sim = new SimulatorAdapter(SPAD500);
    const log: string[] = [];
    const device = await sim.requestDevice();
    const connecting = device.connect();
    await run(500);
    await connecting;
    await device.subscribe(FTMS_SERVICE, CH.machineStatus, dv => log.push(`machine ${[...new Uint8Array(dv.buffer)].map(x => x.toString(16).padStart(2, '0')).join(' ')}`));
    await device.subscribe(FTMS_SERVICE, CH.trainingStatus, dv => log.push(`training ${dv.getUint8(1).toString(16).padStart(2, '0')}`));
    return { sim, log };
  }

  it('a Pause is reported within about a second as paused, then Idle, and no Post-Workout', async () => {
    const { sim, log } = await listen();
    sim.belt.setTarget(2);
    sim.belt.start();
    await run(10_000);
    log.length = 0;
    sim.belt.stop('pause');
    expect(log).toEqual([]);
    await run(1100);
    expect(log).toEqual(['machine 02 02', 'training 01']);
    expect(sim.belt.speed).toBeGreaterThan(0);
    await run(10_000);
    expect(log).toEqual(['machine 02 02', 'training 01']);
    sim.dispose();
  });

  it('a Stop during the countdown is reported within about a second as stopped, then Idle, and no Post-Workout', async () => {
    const { sim, log } = await listen();
    sim.belt.start();
    await run(1000);
    log.length = 0;
    sim.belt.stop('stop');
    expect(log).toEqual([]);
    await run(1100);
    expect(log).toEqual(['machine 02 01', 'training 01']);
    await run(10_000);
    expect(log).toEqual(['machine 02 01', 'training 01']);
    sim.dispose();
  });

  it('a repeated Pause does not put off the report', async () => {
    const { sim, log } = await listen();
    sim.belt.setTarget(2);
    sim.belt.start();
    await run(10_000);
    log.length = 0;
    sim.belt.stop('pause');
    await run(600);
    sim.belt.stop('pause');
    await run(500);
    expect(log).toEqual(['machine 02 02', 'training 01']);
    sim.dispose();
  });

  it('a Start before the report of a Pause: no late "paused"', async () => {
    const { sim, log } = await listen();
    sim.belt.setTarget(2);
    sim.belt.start();
    await run(10_000);
    sim.belt.stop('pause');
    await run(300);
    sim.belt.start();
    await run(10_000);
    expect(log).not.toContain('machine 02 02');
    expect(sim.belt.state).toBe('running');
    sim.dispose();
  });

  it('a Stop before the report of a Pause: only the Stop is reported', async () => {
    const { sim, log } = await listen();
    sim.belt.setTarget(2);
    sim.belt.start();
    await run(10_000);
    log.length = 0;
    sim.belt.stop('pause');
    await run(300);
    sim.belt.stop('stop');
    await run(10_000);
    expect(log).toEqual(['training 0f', 'machine 02 01']);
    sim.dispose();
  });

  it('a Stop of a moving belt stays: Post-Workout at once, the report once the belt stands', async () => {
    const { sim, log } = await listen();
    sim.belt.setTarget(2);
    sim.belt.start();
    await run(10_000);
    log.length = 0;
    sim.belt.stop('stop');
    expect(log).toEqual(['training 0f']);
    await run(2000);
    expect(log).toEqual(['training 0f']);
    await run(5000);
    expect(log).toEqual(['training 0f', 'machine 02 01']);
    sim.dispose();
  });

  it('ignores a speed during the countdown, an incline while standing, and remembers the speed', () => {
    const { belt } = new SimulatorAdapter(SPAD500);
    belt.setIncline(3);
    expect(belt.incline).toBe(0);
    belt.setTarget(4);
    belt.start();
    belt.setTarget(2);
    expect(belt.target).toBe(4);
    belt.dispose();
  });
});
