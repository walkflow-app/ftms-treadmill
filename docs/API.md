# API reference

Everything `ftms-treadmill` exports, with an example for each. Units everywhere: speed in **km/h**, incline in **percent**,
distance in **meters**, time in **milliseconds** (the `time` the treadmill reports is in seconds, as FTMS sends it).

Why the library works the way it does (belt phases, standstill, the limit above 6 km/h, the promises it keeps) is in
[LIBRARY.md](LIBRARY.md). Every example on this page is type-checked in CI (`npm run check:docs`); in the examples, `tm` is a
treadmill made with `createTreadmill()` and connected with `tm.connect(…)`.

- [Entry points](#entry-points)
- [`createTreadmill`](#createtreadmill) and its [options](#treadmilloptions)
- [The treadmill](#the-treadmill): [connecting](#connecting), [the belt](#the-belt), [speed and incline](#speed-and-incline),
  [limits and programs](#limits-and-programs), [raw commands](#raw-commands), [state](#state), [events](#events)
- [Notices](#notices) and [errors](#errors)
- [Adapters](#adapters): [Web Bluetooth](#ftms-treadmillweb-bluetooth), [simulator](#ftms-treadmillsim), [your own](#your-own-adapter)
- [Helpers and constants](#helpers-and-constants)
- [The protocol on its own](#ftms-treadmillprotocol)
- [Recipes](#recipes)

## Entry points

| Import | What | Runs in |
| --- | --- | --- |
| `ftms-treadmill` | `createTreadmill`, the types, the limits and constants | browser and Node |
| `ftms-treadmill/web-bluetooth` | `WebBluetoothAdapter` | browsers with Web Bluetooth (Chrome, Edge, Electron) |
| `ftms-treadmill/sim` | `SimulatorAdapter`, `SimulatedBelt`, `SPAD500` | browser and Node |
| `ftms-treadmill/protocol` | the FTMS parsers and commands on their own | browser and Node |

Import only from these four; nothing else is part of the API. The core never touches the browser, so a page that only
shows the simulator does not need Web Bluetooth.

## `createTreadmill`

`createTreadmill(options?: TreadmillOptions): Treadmill`

Makes a treadmill object. It is not connected yet; give it an adapter with [`connect`](#tmconnectadapter). One object
keeps its limits across connections, so make it once and connect it as often as you like (to a real treadmill, then to the
simulator, and back).

```ts
import { createTreadmill } from 'ftms-treadmill';

const tm = createTreadmill({ speedLimit: 5, maxStep: 0.3 });
console.log(tm.state.speedLimit, tm.state.maxStep); // 5 0.3
```

### `TreadmillOptions`

| Option | Default | Meaning |
| --- | --- | --- |
| `speedLimit` | `DEFAULT_SPEED_LIMIT` (6) | The highest speed ever sent, km/h, `LIMIT_MIN`..`LIMIT_MAX` (1..20). Nonsense (`NaN`) is the default. |
| `limitConfirmed` | `false` | A person agreed to a limit above `LIMIT_CONFIRM_ABOVE` (6 km/h). Without it, such a limit is 6 km/h ([why](LIBRARY.md#speed-limit-above-6-kmh)). |
| `maxStep` | `DEFAULT_MAX_STEP` (0.5) | km/h per speed command while ramping, `MAX_STEP_MIN`..`MAX_STEP_MAX` (0.1..1). |
| `clock` | real time | `{ now(): number; wait(ms): Promise<void> }`, for tests with a fake clock. |

```ts
import { createTreadmill } from 'ftms-treadmill';

// A limit above 6 km/h counts only with the confirmation, which a person gave (ask them in your UI)
const tm = createTreadmill({ speedLimit: 8, limitConfirmed: true });

// Without it, the limit is 6 km/h and a 'limit-unconfirmed' notice says so
const careful = createTreadmill({ speedLimit: 8 });
console.log(careful.state.speedLimit); // 6
```

### `Clock`

The clock the treadmill uses for its timings (ramp interval, start phase, the pause between two attempts to stop). Pass
your own to test code that uses the library without waiting:

```ts
import { createTreadmill, type Clock } from 'ftms-treadmill';

let t = 0;
const clock: Clock = {
  now: () => t,
  wait: async ms => { t += ms; },
};
const tm = createTreadmill({ clock });
```

## The treadmill

`Treadmill` is what `createTreadmill` returns. Every method and field also carries a short description that editors show
on hover. No method throws once connected (only `connect` can); a command that fails
returns `false` or `null` and sends a [notice](#notices).

### Connecting

#### `tm.connect(adapter)`

`connect(adapter: BleAdapter): Promise<ConnectResult>`

Asks the adapter for a device (with Web Bluetooth: the browser's device picker), connects, subscribes to what the treadmill
reports, reads what it can do and asks for control. Calling it again while connected returns the same result. If it is
called again while an earlier call is still connecting, the newest call keeps the connection; the earlier one rejects with
a `TreadmillError` with the code `superseded` if it would have succeeded (ignore that one quietly), or with its own error,
and touches nothing of the session.

Throws if there is no device (the person closed the picker) or the device has no FTMS service; the error is the adapter's
own (with Web Bluetooth a `DOMException`, e.g. `NotFoundError` when the picker was closed). If `disconnect()` is called or the
connection is lost before it is ready, it rejects with a `TreadmillError` with the code `not-connected`.

```ts
import { createTreadmill } from 'ftms-treadmill';
import { WebBluetoothAdapter } from 'ftms-treadmill/web-bluetooth';

const tm = createTreadmill();
document.querySelector('#connect')!.addEventListener('click', async () => {
  // Web Bluetooth only opens its picker during a click (a "user gesture")
  try {
    const info = await tm.connect(new WebBluetoothAdapter());
    console.log(info.deviceName, info.speedRange, info.inclRange, info.hasHeartRate);
  } catch (e) {
    console.log('not connected:', e);
  }
});
```

#### `ConnectResult`

| Field | Meaning |
| --- | --- |
| `deviceName` | the name the device advertises, if any |
| `features` | the treadmill's FTMS features ([`Features`](#features)), if readable |
| `speedRange` | the speeds it accepts ([`Range`](#range)), if readable; until then 1–12 km/h is assumed |
| `inclRange` | the inclines it accepts, if readable |
| `hasHeartRate` | it offers the Heart Rate service (heart rate then comes as the `heartRate` event) |

#### `tm.disconnect()`

`disconnect(): void`

Ends the connection. The `disconnected` event follows. While `connect()` is still under way (also while the device is being
chosen), it gives that up: `connect()` rejects with `not-connected` once the attempt or the picker has ended, and
`disconnected` comes only if there was a connection. **It does not stop the belt**: stop first if it may be running.

```ts
if (tm.state.maybeRunning) await tm.stop();
tm.disconnect();
```

### The belt

#### `tm.start()`

`start(): Promise<boolean>`

Asks for control, sets the treadmill's lowest speed (so it does not jump back to the speed it had last time), sends Start
and then ramps up to the last speed asked for on this connection, if any (a new connection forgets it, and so
`state.target` is `null` after `disconnected`). `true` if both Request Control and Start went through; `false` if one
failed or a Stop or Pause came in while it was on its way (then nothing more of it is sent). While a Stop or Pause is
still being sent or sent again, `start()` sends nothing and returns `false`: the Stop keeps its attempts.

A stop the treadmill reports (Machine Status stopped, paused or safety key) while Start is being written also makes
`start()` return `false`, and the wait after a stop is kept (see `setSpeed`). If that report was a late echo of an earlier
stop, the treadmill may still have taken the Start: the belt then runs at its lowest speed while `start()` returned `false`.
Nothing faster is sent until the wait ends (as described under `setSpeed`; `stop()` and then `start()` always end it); a second `start()`
on that belt gives `start-belt-moving`.

Start is **not sent** when the lowest speed was not set: the write failed, the limit is below the treadmill's lowest speed
(`no-allowed-speed`), or the treadmill refused it. It waits up to one second for the treadmill's answer to that speed; a
treadmill that does not answer is let through, one that refuses it is not; only the answer to that very write counts (an
answer that came before it, or one to a raw Set Speed, does not). `start()` then returns `false` and sends
`start-speed-failed`. After a failed start the ramp is reset (`state.target` is `null` until the next `start()`), but the speed asked for last is
kept: the next `start()` ramps up to it again.

On a belt measured moving (`MOVING_KMH` or more) `start()` sends nothing, leaves a ramp alone, returns `false` and sends
`start-belt-moving`: setting the lowest speed there would slow the belt down in one step. A reading counts when it is at most 5 s
old, or older while the belt counts as started (`start()` or Machine Status 'started', and no stop since), so an app that
calls `start()` after an `await` cannot do it; a treadmill that stops reporting once the belt stands does not lock Start.
`state.controls.start` follows the same rule, so it is `false` exactly when `start()` would send nothing for this reason.
The effect: a treadmill that stops reporting and was stopped at its console without a "stopped" status (the last reading still
moving, the belt still counting as started) keeps `controls.start` `false` until `stop()` is called. Stop is always available
and clears the started state, so the person is never locked out.

Check `tm.state.controls.start` before offering Start: it is `false` while the belt may still be moving, a start is under
way or a program runs.

```ts
tm.setSpeed(3); // chosen while the belt stands: held, and ramped up to after Start
if (tm.state.controls.start && (await tm.start())) {
  console.log('belt starting, phase:', tm.state.belt); // 'starting', then 'running'
}
```

#### `tm.stop()`

`stop(): Promise<boolean>`

Stops the belt: forgets the ramp, ends a running program (`ended` with `'stop'`), and sends Stop **urgently**, ahead of
everything queued. If it did not get through, it is sent again, up to `STOP_ATTEMPTS` times, `STOP_RETRY_MS` apart, and
asks for control first if the treadmill reported it lost (also when it refused an earlier Stop for missing control: the
next Stop asks first). As soon as the first attempt failed
while still connected, `state.stopFailed` becomes `true` and `stopFailed` is sent: tell the person to stop the belt on the
treadmill (it goes away again, with `stopFailed` `false`, when a later attempt gets through). If every attempt failed,
it returns `false`.

Stop is always allowed while connected (`state.controls.stop`).

```ts
document.addEventListener('keydown', e => {
  if (e.key === 'Escape') void tm.stop();
});

if (!(await tm.stop())) console.log('Could not stop: use the stop button or the safety key on the treadmill');
```

#### `tm.pause()`

`pause(): Promise<boolean>`

Like `stop`, but sends Pause (the treadmill keeps its distance and time). `ended` comes with `'pause'`. After a pause,
`start` resumes and ramps up to the speed it had.

```ts
if (tm.state.controls.pause) await tm.pause();
// later
await tm.start(); // back up to the speed before the pause
```

### Speed and incline

#### `tm.setSpeed(kmh, options?)`

`setSpeed(kmh: number, options?: { source?: CommandSource }): number | null`

Sets the speed to go to. Returns the target it will actually ramp to (inside the treadmill's range, capped by
`state.effectiveMax`, rounded to 0.1 km/h), or `null` if not connected, `kmh` is not a number or no speed is allowed. It does not wait for the belt.

How it gets there: in steps of at most `maxStep`, one command at most every `RAMP_INTERVAL_MS` (1.5 s), only while the
belt moves. Before Start, or while the belt still stands, the speed is held (`speed-held-until-moving`) and ramped to
once it moves. A treadmill that reports `Pre-Workout` (`0e`) counts down after Start (3 s on a Sportstech sPad 500) and
ignores speed commands then, though it reports a speed; the target stays held until another training status comes, or for
at most 8 s after the `0e`, and is ramped to from there. After `start()` this also applies when the treadmill reports the
start speed (within 0.1 km/h) before its `0e`, as long as no faster speed was sent or reported.

After a stop of any kind (`stop()`, `pause()`, a raw Stop or Pause, the treadmill's own stop or safety key, a standstill
end, or the training status `Post-Workout` (`0f`), which some treadmills report 4 to 8 s before their Machine Status "stopped";
a wait that only `0f` started ends by itself after about 10 s if no stop report and no Stop of the app follows)
the belt coasts down while it still reports speeds above 0, and nothing is sent then either (`speed-held-until-moving`).
The wait ends only on what the belt is seen to do, never on a message alone:

- **Standing:** readings below `STANDING_KMH` (0.1 km/h) at least 1 s apart, none above in between. One spurious 0.0 does
  not count.
- **Running again:** three or more readings at or above `MOVING_KMH` (0.3 km/h) over at least 3 s, none lower than the one
  before, the latest at least 0.5 km/h higher than the first. Equal readings, or one that jitters up by 0.1, are not
  enough: a stopping belt can report its old speed for a while or hold one value as it slows down, but its readings do not
  rise. A belt restarted on the treadmill runs up from
  standing, so its readings rise, also when it reported no reading below `STANDING_KMH` and no `started`. From then on the
  governor behaves as without a stop: a lowered limit (`setLimits`) is sent, a held speed is ramped to.
- If none of these is seen (a belt restarted on the treadmill whose readings never rise, for example because the treadmill
  reports nothing while it runs up), the speed stays held and a lowered limit is not sent; `stop()` and then `start()` end
  the wait.
- **A new run:** `start()` once its Start went out (a `start()` that fails keeps the wait), or a raw Start once it went out
  (a stop sent or reported by the treadmill while the Start is being written keeps the wait, and `start()` then returns
  `false`).
- A Machine Status `started` alone does not end the wait, whatever the last reading was.
- Meanwhile the speed asked for after the stop (with `setSpeed`) is held and ramped to once the wait has ended and the belt
  moves. The stop itself clears `state.target`; without a new `setSpeed`, the speed asked for last is ramped to again after
  `start()` ([promise 3](LIBRARY.md#what-the-library-promises)). A lowered limit is not sent while the wait lasts (see `setLimits`; the
  target still comes down; the stop already brings the belt down).
- `speed-held-until-moving` can come while the belt visibly moves (coasting down). A text that fits every case says that
  the speed is held and not sent yet ("5 km/h held for now"), not that it starts once the belt moves.

`source` says who asked: `'manual'` (default: a button, a key, a preset) or `'program'` (a workout or route). A program's
speed is watched for a belt that stands still while `setProgramActive(true)` is set ([Standstill](LIBRARY.md#standstill)).

```ts
const target = tm.setSpeed(4.2);
if (target === null) console.log('no speed allowed now');
else console.log(`ramping to ${target} km/h`); // 4.2, or less if the limit is lower

// a workout step
tm.setSpeed(5, { source: 'program' });
```

#### `tm.changeSpeed(deltaKmh, options?)`

`changeSpeed(deltaKmh: number, options?: { source?: CommandSource }): number | null`

`setSpeed` relative to the current target (or, without one, the speed last sent). For + and − buttons.

```ts
document.querySelector('#faster')!.addEventListener('click', () => tm.changeSpeed(+0.1));
document.querySelector('#slower')!.addEventListener('click', () => tm.changeSpeed(-0.1));
```

#### `tm.setIncline(pct)`

`setIncline(pct: number): Promise<boolean>`

Sets the incline, clamped to the treadmill's range (0 to 15 % if the range could not be read) and rounded to 0.1 %. Never
throws: `false` if the treadmill cannot set an incline (see [`inclineSupport`](#inclinesupportfeatures-range)), `pct` is
not a finite number or the command failed. Unlike the speed,
there is no ramp: treadmills move the incline slowly by themselves.

```ts
const info = await tm.connect(adapter);
if (info.inclRange) await tm.setIncline(2.5);
```

### Limits and programs

#### `tm.setLimits(limits)`

`setLimits(limits: { speedLimit?: number; limitConfirmed?: boolean; maxStep?: number }): void`

Changes the limit or the step while running. Lowering the limit takes effect at once: a target above it comes down
(`limit-lowered`). The new limit is sent in one command, not in steps, when it is at or below the last command, or when two
readings at least 1 s apart show the belt above it; otherwise the target (at most the new limit) is approached in steps of at
most `maxStep` from the last command, and the limit is sent in one command as soon as two readings at least 1 s apart show
the belt above it. A limit above 6 km/h needs
`limitConfirmed: true` **in the same call**: the confirmation belongs to the value it was given with. While the speed is
held after a stop and the belt still coasts down (see `setSpeed`), a lowered limit is not sent either: a speed that is held
comes down to it, but without one the limit does not become the target. If the belt runs again and is above the limit, then or
later, the limit is sent; once it stood or a new Start went out, nothing is (`stop()` and then `start()` end the wait otherwise). A slower speed you asked for stays the
target when the limit is lowered on the way down to it. A limit that is not
a finite number is ignored, and the one in force stays.

```ts
tm.setLimits({ speedLimit: 4 });                        // lower: always taken
tm.setLimits({ speedLimit: 9, limitConfirmed: true });  // higher than 6: only with the person's yes
tm.setLimits({ maxStep: 0.2 });                         // gentler ramps
```

#### `tm.setProgramActive(active)`

`setProgramActive(active: boolean): void`

Tell the treadmill that a workout or route of yours is running. While it is, Start is locked (`state.controls.start` is
`false`), so nobody starts the belt a second time by hand. `false` ends the standstill watch.

The library ends nothing on its own: listen to `ended` and stop your program there.

```ts
tm.setProgramActive(true);
const off = tm.on('ended', () => {
  tm.setProgramActive(false);
  off();
  console.log('workout over');
});
```

### Raw commands

#### `tm.sendRaw(bytes, options?)`

`sendRaw(bytes: number[], options?: { confirmed?: boolean }): Promise<RawResult>`

Sends Control Point bytes as they are, for an experiment console. The list is a plain array of 1 to 512 numbers, each an
integer from 0 to 255; anything else (a typed array such as `Uint8Array` too) is not sent (`blocked` with
`console-bad-bytes`). The list is copied once, and the copy is what is checked and sent, so the check sees exactly the bytes
that go out. They are checked against the same limit, step and interval as everything else: a Set Speed above the limit, a
jump bigger than `maxStep`, speed commands closer than 1.5 s (or while another one is still being written) or Heart Rate
opcodes are not sent (`blocked`). A raw Set Speed counts as the last command only if it was written, and one that still waits
is withdrawn by a limit lowered below it and by everything that ends the ramp: a stop, a start, a refused speed, a lost
connection (`ok: false`). A raw Start counts as a start (`state.belt` is `starting`, `state.controls.start` is `false`). It
needs `confirmed: true` (`needs-confirmation`) because the belt then starts without the start speed being set. A raw Stop or
Pause is a Stop or Pause like `tm.stop()` and `tm.pause()`: it ends a program (`ended` with `'console'`) and any Start still being sent,
goes out urgently, is sent again if it fails and sets `stopFailed` when an attempt failed.

```ts
import { parseHexBytes } from 'ftms-treadmill';

const bytes = parseHexBytes('02 2c 01'); // Set Speed 3.00 km/h
if (bytes) {
  const r = await tm.sendRaw(bytes);
  if (r.action === 'blocked') console.log('blocked:', r.reason.code);
  if (r.action === 'needs-confirmation') console.log('ask the person first, then sendRaw(bytes, { confirmed: true })');
  if (r.action === 'sent') console.log(r.ok ? 'sent' : 'failed');
}
```

#### `RawResult`

| `action` | Means |
| --- | --- |
| `not-connected` | nothing sent |
| `blocked` | not sent; `reason` is a [`ConsoleBlock`](#consoleblock) |
| `needs-confirmation` | a raw Start; send again with `{ confirmed: true }` |
| `sent` | sent; `ok` says whether the treadmill took it |

### State

#### `tm.state`

`readonly state: TreadmillState`

A fresh snapshot (a `TreadmillState`) each time you read it. Read it whenever you draw; the [events](#events) tell you when to draw.

| Field | Meaning |
| --- | --- |
| `connected` | connected to a treadmill |
| `belt` | what the belt does: a [`BeltPhase`](#beltphase) |
| `controls` | `{ start, pause, stop }`: which buttons may be used now. **Stop is `true` whenever connected.** |
| `maybeRunning` | the belt may be moving; when in doubt `true` |
| `lastMeasured` | the last speed the treadmill reported, km/h |
| `target` | where the ramp is going, or `null` |
| `lastCommand` | `{ kmh, at }` of the last speed sent, or `null` |
| `ramping` | a ramp is under way |
| `speedLimit`, `limitConfirmed`, `maxStep` | the limits in force |
| `deviceRange` | `{ min, max }` the treadmill reported (1–12 before it did) |
| `effectiveMax` | the highest speed ever sent: the device maximum, capped by the limit |
| `inclineRange` | the incline range, or `null` |
| `controlLost` | the treadmill gave control to someone else; the next Start or Stop asks for it again |
| `stopFailed` | a Stop or Pause did not get through: the person has to stop the belt on the treadmill |
| `programActive` | what you told `setProgramActive` |

```ts
function draw() {
  const s = tm.state;
  (document.querySelector('#start') as HTMLButtonElement).disabled = !s.controls.start;
  (document.querySelector('#pause') as HTMLButtonElement).disabled = !s.controls.pause;
  (document.querySelector('#stop') as HTMLButtonElement).disabled = !s.controls.stop;
  document.querySelector('#speed')!.textContent = `${s.lastMeasured ?? 0} km/h → ${s.target ?? '–'}`;
  document.querySelector('#warning')!.toggleAttribute('hidden', !s.stopFailed);
}
for (const e of ['data', 'phase', 'target', 'stopFailed', 'disconnected'] as const) tm.on(e, draw);
setInterval(draw, 500); // the belt phase also changes with time (a start that is never measured ends)
```

#### `BeltPhase`

`'unknown' | 'standing' | 'starting' | 'running' | 'stopping'`

| Phase | Means |
| --- | --- |
| `unknown` | connected, nothing reported yet |
| `starting` | Start was sent, the belt does not move yet (until it is measured at `MOVING_KMH` or more, at most `START_MS`) |
| `running` | the belt moves |
| `stopping` | Stop or Pause was sent, or the treadmill reported a stop, and the belt still moves (at most `STOP_MAX_MS`) |
| `standing` | the belt stands (below `STANDING_KMH`) |

```ts
import type { BeltPhase } from 'ftms-treadmill';

const banner: Record<BeltPhase, string> = {
  unknown: '', standing: 'Ready', starting: 'Starting…', running: 'Walking', stopping: 'Stopping…',
};
tm.on('phase', p => { document.querySelector('#banner')!.textContent = banner[p]; });
```

### Events

#### `tm.on(event, listener)`

`on<E extends keyof TreadmillEventMap>(event: E, listener: (payload: TreadmillEventMap[E]) => void): () => void`

Adds a listener and returns the function that removes it. A listener that throws, or an async one that rejects, is reported a
moment later (in a browser as an uncaught error of the page, through `reportError`; in Node with `console.error`, because an
uncaught error would end the process while the belt runs) but never gets in the way: a Stop goes out whatever your display does.

```ts
const off = tm.on('data', d => console.log(d.speed));
// later
off();
```

#### `TreadmillEventMap`

| Event | Payload | When |
| --- | --- | --- |
| `data` | [`TreadmillData`](#treadmilldata) | the treadmill reports (about once a second) |
| `heartRate` | `number` (bpm) | the Heart Rate service reports |
| `machineStatus` | `{ event: MachineEvent \| null; hex: string }` | the treadmill reports a change ([`MachineEvent`](#machineevent)) |
| `trainingStatus` | `{ hex; status: number \| null; text: string \| null }` | the treadmill's training status (e.g. `'Pre-Workout'`). `Pre-Workout` (`0e`) holds the ramp for the start countdown and `Post-Workout` (`0f`) also counts as the hint of a stop, see [`setSpeed`](#tmsetspeedkmh-options) and promise 7 in docs/LIBRARY.md |
| `controlResponse` | [`ControlPointResponse`](#controlpointresponse) | every answer to a command, also an OK |
| `notice` | [`Notice`](#notices) | something worth telling the person or a log |
| `log` | `string` | protocol lines (bytes sent, an answer that could not be read); not for people |
| `ended` | `{ reason: EndReason }` | the belt was stopped, or stopped by itself: end your program (once per run, see [`EndReason`](#endreason)) |
| `stopFailed` | `boolean` | a Stop or Pause did not get through at the first attempt, the next ones may still follow (`true`), or one did (`false`); also `true` when the treadmill refused a Stop of a belt that may be running |
| `phase` | `BeltPhase` | after a start or stop request, after connecting; `state.belt` also moves with time |
| `target` | `undefined` | target, last command or ramp changed |
| `disconnected` | `{ wasRunning: boolean }` | the connection is gone; `wasRunning`: the belt may still be moving |

```ts
tm.on('data', d => console.log(`${d.speed} km/h, ${d.dist} m, ${d.time} s`));
tm.on('heartRate', bpm => console.log(`${bpm} bpm`));
tm.on('machineStatus', s => { if (s.event?.kind === 'control-lost') console.log('control lost'); });
tm.on('trainingStatus', s => console.log('training status:', s.text));
tm.on('controlResponse', r => { if (r.result !== 1) console.log(`op 0x${r.requestOp.toString(16)} refused: ${r.result}`); });
tm.on('notice', n => console.log('notice', n.code, n));
tm.on('log', line => console.debug(line));
tm.on('ended', e => console.log('belt ended:', e.reason));
tm.on('stopFailed', failed => { document.querySelector('#warning')?.toggleAttribute('hidden', !failed); });
tm.on('phase', p => console.log('phase', p));
tm.on('target', () => console.log('target', tm.state.target));
tm.on('disconnected', e => { if (e.wasRunning) alert('Connection lost. The belt may still be running!'); });
```

`stopFailed` (`true`) comes as soon as the first attempt to stop failed, while the next attempts are still to be made. Show it
without blocking (a banner, not `alert()`: a dialog that waits for a click holds the retries up on the same thread).

#### `EndReason`

| Reason | The belt ended because |
| --- | --- |
| `stop`, `pause` | you called `stop` or `pause` |
| `console` | a raw Stop or Pause was sent with `sendRaw` |
| `machine-stopped`, `machine-paused` | someone stopped or paused it on the treadmill (or its remote) |
| `safety-key` | the safety key was pulled |
| `standstill` | it stood still for 8 s while a program wanted it to move ([Standstill](LIBRARY.md#standstill)) |

`ended` comes **once per run of the belt**: your `stop()` sends `'stop'`, and when the treadmill then reports that it
stopped, no second `ended` follows (the `machineStatus` event still does). A new run starts with `start()`, a raw Start,
a start on the treadmill itself, the belt measured moving again after it stood, `setProgramActive(true)` or a new
connection; its end is told again. So a program you start always hears about its end.

#### `CommandSource`

`'program' | 'manual'`: who asked for a speed, see [`setSpeed`](#tmsetspeedkmh-options).

## Notices

The library has no texts. What it finds or what goes wrong comes as a `Notice`: a `code` and its values. Turn them into
words in your language; TypeScript checks that you handled every code if you switch over them:

```ts
import type { Notice } from 'ftms-treadmill';

function noticeText(n: Notice): string {
  switch (n.code) {
    case 'device': return `Device: ${n.name ?? 'unnamed'}`;
    case 'device-info': return `${n.field}: ${n.value}`;
    case 'not-subscribable': return `Characteristic 0x${n.uuid.toString(16)} cannot be subscribed`;
    case 'features': return `Reports: ${n.names.join(', ')}`;
    case 'controllable': return `Can be set: ${n.names.join(', ')}`;
    case 'features-unreadable': return 'Features could not be read';
    case 'speed-range': return `Speeds ${n.range.min}–${n.range.max} km/h`;
    case 'speed-range-unreadable': return 'Speed range could not be read';
    case 'incline-range': return `Incline ${n.range.min}–${n.range.max} %`;
    case 'incline-range-unreadable': return 'Incline range could not be read';
    case 'heart-rate': return n.available ? 'Heart rate available' : 'No heart rate';
    case 'write-dropped': return `Command dropped before it was sent: ${n.bytes}`;
    case 'write-failed': return `Command failed: ${typeof n.error === 'string' ? n.error : n.error.message}`;
    case 'no-allowed-speed': return `No speed allowed (${n.min}–${n.max} km/h)`;
    case 'speed-held-until-moving': return `${n.kmh} km/h held for now`;
    case 'ramp-aborted': return 'Speed change ended';
    case 'start-speed-failed': return 'Start speed could not be set, not started';
    case 'start-belt-moving': return 'The belt is already moving';
    case 'speed-refused': return 'The treadmill refused the speed';
    case 'limit-lowered': return `Limit lowered: now ${n.kmh} km/h`;
    case 'limit-unconfirmed': return `${n.requested} km/h needs a confirmation; ${n.applied} km/h for now`;
    case 'console-bad-bytes': return 'At least one byte, each 00-ff';
    case 'console-set-speed-length': return 'Set Speed needs 3 bytes';
    case 'console-over-limit': return `${n.kmh} km/h is above the limit (${n.max})`;
    case 'console-jump': return `Jump ${n.from} → ${n.to} is bigger than ${n.maxStep} km/h`;
    case 'console-too-soon': return `Wait ${n.intervalMs} ms between speed commands`;
    case 'console-heart-rate': return 'Heart rate commands are not sent';
  }
}
tm.on('notice', n => console.log(noticeText(n)));
```

| Code | Values | When |
| --- | --- | --- |
| `device` | `name` | a device was chosen |
| `device-info` | `field` (`manufacturer`, `model`, `firmware`), `value` | read from Device Information |
| `not-subscribable` | `uuid` | Machine Status or Training Status cannot be subscribed (the treadmill works without) |
| `features`, `controllable` | `names` | what the treadmill reports and what it can be set to |
| `features-unreadable` | | its features could not be read |
| `speed-range`, `incline-range` | `range` | the ranges it accepts |
| `speed-range-unreadable`, `incline-range-unreadable` | | not readable; 1–12 km/h is assumed for the speed |
| `heart-rate` | `available` | whether it offers heart rate |
| `write-dropped` | `bytes` | a waiting command was dropped because a Stop or Pause went first, or, for a speed, because the limit was lowered below it or the ramp it belongs to ended while it waited |
| `write-failed` | `error`: a [`TreadmillErrorCode`](#treadmillerror) or `{ message }` | a command did not go through |
| `no-allowed-speed` | `min`, `max` | the limit is below the treadmill's lowest speed: nothing can be sent |
| `speed-held-until-moving` | `kmh` | the speed is held and not sent yet: the belt does not move yet, or it still coasts down after a stop (see `setSpeed`) |
| `ramp-aborted` | | a speed command of the ramp could not be written; the ramp ended (a speed the treadmill refuses is `speed-refused`) |
| `start-speed-failed` | | the lowest speed could not be set or was refused, so no Start was sent (`start()` returned `false`) |
| `start-belt-moving` | | `start()` on a belt measured moving: nothing was sent (`start()` returned `false`) |
| `speed-refused` | | the treadmill refused a speed |
| `limit-lowered` | `kmh` | the target came down to a lowered limit |
| `limit-unconfirmed` | `requested`, `applied` | a limit above 6 km/h without `limitConfirmed` |
| `console-…` | see [`ConsoleBlock`](#consoleblock) | a raw command was blocked |

### `ConsoleBlock`

Why `sendRaw` did not send: `{ code: 'console-bad-bytes' }`, `{ code: 'console-set-speed-length' }`, `{ code: 'console-over-limit'; kmh; max }`,
`{ code: 'console-jump'; from; to; maxStep }`, `{ code: 'console-too-soon'; intervalMs }`, `{ code: 'console-heart-rate' }`.

```ts
const r = await tm.sendRaw([0x02, 0xe8, 0x03]); // 10.00 km/h
if (r.action === 'blocked' && r.reason.code === 'console-over-limit') console.log(`max ${r.reason.max} km/h`);
```

## Errors

### `TreadmillError`

`class TreadmillError extends Error { readonly code: TreadmillErrorCode }`

Why talking to the treadmill failed. The library catches it itself and reports it as `write-failed`; you meet it in that
notice's `error`, or when your own [adapter](#your-own-adapter) throws it.

### `TreadmillErrorCode`

`'no-gatt' | 'not-connected' | 'write-timeout' | 'superseded'` (`write-timeout`: a write got no answer within
`WRITE_TIMEOUT_MS`; `connect()` itself rejects with `superseded` or `not-connected`, see [`tm.connect`](#tmconnectadapter)).

```ts
import { TreadmillError } from 'ftms-treadmill';

tm.on('notice', n => {
  if (n.code === 'write-failed' && n.error === 'write-timeout') console.log('the treadmill did not answer');
});
const e = new TreadmillError('not-connected');
console.log(e.name, e.code); // TreadmillError not-connected
```

## Adapters

The treadmill talks to Bluetooth through an adapter: Web Bluetooth in browsers, the simulator anywhere, or your own.

### `ftms-treadmill/web-bluetooth`

#### `WebBluetoothAdapter`

`new WebBluetoothAdapter()`, the only part of the library that touches `navigator.bluetooth`.

- `availability(): Promise<BleAvailability>`: `{ ok: true }`, or `{ ok: false, reason: 'no-api' }` (the browser has no Web
  Bluetooth) or `'no-adapter'` (no Bluetooth on this computer, or it is off).
- `requestDevice(services)`: opens the browser's picker; called by `connect`, not by you.

```ts
import { WebBluetoothAdapter } from 'ftms-treadmill/web-bluetooth';

const bt = new WebBluetoothAdapter();
const a = await bt.availability();
if (!a.ok) {
  console.log(a.reason === 'no-api' ? 'Use Chrome or Edge' : 'Switch Bluetooth on');
} else {
  document.querySelector('#connect')!.addEventListener('click', () => tm.connect(bt));
}
```

### `ftms-treadmill/sim`

#### `SimulatorAdapter`

`new SimulatorAdapter(options?: Partial<SimOptions>)`

A simulated FTMS treadmill that speaks real FTMS bytes, so everything above it runs exactly as with hardware. For demos,
tests and trying the library in Node. Its belt keeps running when the connection is lost, like a real one may.

- `belt`: the [`SimulatedBelt`](#simulatedbelt), to look at what the "hardware" does
- `simulateConnectionLoss()`: the connection drops (the belt keeps running)
- `pullSafetyKey()`: the belt stops at once and the treadmill reports it
- `dispose()`: disconnects and stops its timers (call it when done, e.g. at the end of a test)

```ts
import { createTreadmill } from 'ftms-treadmill';
import { SimulatorAdapter } from 'ftms-treadmill/sim';

const sim = new SimulatorAdapter({ speedRange: [0.5, 6, 0.1], countdownMs: 1000 });
const tm = createTreadmill();
tm.on('ended', e => console.log('ended:', e.reason)); // 'safety-key'

await tm.connect(sim);
await tm.start();
sim.pullSafetyKey();
sim.dispose();
```

#### `SimOptions`

| Option | Default | Meaning |
| --- | --- | --- |
| `name` | `'Walkflow Simulator'` | the advertised name |
| `speedRange` | `[1, 8, 0.1]` | min, max, step in km/h |
| `inclRange` | `[0, 10, 1]` | min, max, step in % |
| `incline` | `true` | `false`: a treadmill without incline |
| `heartRate` | `false` | offers a Heart Rate service |
| `countdownMs` | `3000` | the countdown after Start, before the belt moves |
| `accel` | `1` | how fast the belt changes speed, km/h per second |
| `tickMs`, `notifyMs` | `100`, `1000` | how often the belt moves on, how often it reports |
| `connectDelayMs`, `writeDelayMs` | `300`, `20` | how long connecting and a write take |
| `version` | `'dev'` | the firmware it reports |
| `stopDecel` | twice `accel` | how fast the belt slows down after a Stop or Pause, km/h per second |
| `reportsStopWhenStanding` | `false` | Machine Status "stopped" or "paused" comes only once the belt stands |
| `postWorkoutOnStop` | `false` | Training Status Post-Workout (`0f`) at once on a Stop or Pause, in place of Idle |
| `pauseReportMs` | none, reported like a Stop | a Pause, and a Stop during the countdown, are reported this many ms after the command as Machine Status, then Idle, without Post-Workout and without waiting for the belt to stand; a Stop of a moving belt is not changed |
| `ignoresSpeedInCountdown` | `false` | a Set Speed during the countdown is answered OK and does nothing |
| `reportsSpeedInCountdown` | `false` | the lowest speed is reported during the countdown, the first reading before the countdown's status (that order is suspected, not seen in a log) |
| `remembersSpeed` | `false` | Start runs up to the last Set Speed by itself |
| `reportsTarget` | `true` | a new target speed is told as Machine Status `05` |
| `inclineOnlyWhileRunning` | `false` | Set Inclination while the belt does not run is answered OK and does nothing |

#### `SPAD500`

Options that behave like a measured walking pad (Sportstech sPad 500): Post-Workout at once on a stop and the report once
the belt stands (about 12 s from 6 km/h), speeds ignored during the countdown, a remembered speed, no Machine Status `05`,
incline only while running, levels 0 to 5. A Pause, and a Stop during the countdown, are reported within about a second,
without Post-Workout. It has no safety key. Combine it with other options as
`{ ...SPAD500, heartRate: true }`. Test against it what rests on how a real treadmill behaves:

```ts
import { createTreadmill } from 'ftms-treadmill';
import { SimulatorAdapter, SPAD500 } from 'ftms-treadmill/sim';

const sim = new SimulatorAdapter(SPAD500);
const tm = createTreadmill();
await tm.connect(sim);
await tm.start();
sim.dispose();
```

#### `SimulatedBelt`

The simulator's "physical" belt (`sim.belt`): `state` (`'stopped' | 'countdown' | 'running' | 'paused'`), `speed`,
`target`, `incline`, `dist`, `elapsed`, `kcal`, `moving`. It lives on across connections. Read it in tests to check what
the treadmill would really do:

```ts
import { SimulatorAdapter } from 'ftms-treadmill/sim';

const sim = new SimulatorAdapter();
await tm.connect(sim);
await tm.start();
tm.setSpeed(3);
console.log(sim.belt.state, sim.belt.speed, sim.belt.target);
```

### Your own adapter

To use another Bluetooth stack (Node with a BLE library, React Native, a native shell), implement two small interfaces
and pass your adapter to `connect`. Services and characteristics are 16-bit UUIDs as numbers ([`Uuid`](#uuid)).

#### `BleAdapter`

| Member | |
| --- | --- |
| `kind: string` | a name for logs, e.g. `'noble'` |
| `availability(): Promise<BleAvailability>` | whether Bluetooth can be used |
| `requestDevice(optionalServices: Uuid[]): Promise<BleDevice>` | find the treadmill (the services it will use are given) |

#### `BleDevice`

| Member | |
| --- | --- |
| `name`, `connected` | |
| `connect(): Promise<void>`, `disconnect(): void` | `disconnect()` can be called while `connect()` is still pending: give the attempt up if you can (`connect()` rejects); if not, the library lets the device go once it is connected |
| `onDisconnected(cb)` | call `cb` exactly once per connection, also after `disconnect()` |
| `read(service, characteristic): Promise<DataView>` | |
| `subscribe(service, characteristic, cb): Promise<void>` | register `cb` **before** enabling notifications |
| `write(service, characteristic, data: Uint8Array): Promise<void>` | write **with response**; resolve once the device answered |

```ts
import { createTreadmill, type BleAdapter, type BleAvailability, type BleDevice, type Uuid } from 'ftms-treadmill';

/** A device behind some other Bluetooth library: fill in the calls of that library */
class MyDevice implements BleDevice {
  name: string | undefined = 'My treadmill';
  connected = false;
  private onGone: (() => void) | null = null;
  async connect() { this.connected = true; }
  disconnect() { this.connected = false; this.onGone?.(); }
  onDisconnected(cb: () => void) { this.onGone = cb; }
  async read(service: Uuid, characteristic: Uuid): Promise<DataView> {
    throw new Error(`read 0x${characteristic.toString(16)} of 0x${service.toString(16)}: not implemented`);
  }
  async subscribe(_service: Uuid, _characteristic: Uuid, _cb: (dv: DataView) => void) { /* register, then enable */ }
  async write(_service: Uuid, _characteristic: Uuid, _data: Uint8Array) { /* write with response */ }
}

class MyAdapter implements BleAdapter {
  readonly kind = 'my-stack';
  async availability(): Promise<BleAvailability> { return { ok: true }; }
  async requestDevice(_optionalServices: Uuid[]): Promise<BleDevice> { return new MyDevice(); }
}

await createTreadmill().connect(new MyAdapter());
```

#### `BleAvailability`

`{ ok: true } | { ok: false; reason: 'no-api' | 'no-adapter' }`

#### `Uuid`

`number`: a 16-bit Bluetooth UUID, e.g. `0x1826` for the Fitness Machine Service.

## Helpers and constants

### `inclineSupport(features, range)`

`inclineSupport(features: Features | undefined, range: Range | undefined): InclineSupport`

What the treadmill can do with the incline: `settable` (it accepts Set Inclination: show incline buttons) and `reported`
(it reports the incline: show the figure). Asks the treadmill's features; nothing is assumed.

```ts
import { inclineSupport } from 'ftms-treadmill';

const info = await tm.connect(adapter);
const incline = inclineSupport(info.features, info.inclRange);
document.querySelector('#incline-buttons')!.toggleAttribute('hidden', !incline.settable);
document.querySelector('#incline-figure')!.toggleAttribute('hidden', !incline.reported);
```

### `InclineSupport`

`{ settable: boolean; reported: boolean }`

### `clampIncline(pct, range)`

`clampIncline(pct: number, range: Range | undefined): number`

The incline that would be sent: rounded to 0.1 % and inside the range; without a range (it could not be read) inside 0 to
15 %. `NaN` for a value that is no incline (not finite, or beyond what Set Inclination can carry): nothing is sent then.
`setIncline` does this itself; use it to show the value before it is sent.

```ts
import { clampIncline } from 'ftms-treadmill';

console.log(clampIncline(12.34, { min: 0, max: 10, step: 0.5 })); // 10
console.log(clampIncline(2.34, undefined));                      // 2.3
console.log(clampIncline(40, undefined));                        // 15
```

### `parseHexBytes(text)`

`parseHexBytes(text: string): number[] | null`

Strict hex bytes for `sendRaw`: one or two hex digits per byte, separated by spaces or commas; `null` for anything else.

```ts
import { parseHexBytes } from 'ftms-treadmill';

console.log(parseHexBytes('08 01'));   // [8, 1]
console.log(parseHexBytes('0x08 01')); // null
```

### Constants

| Constant | Value | Meaning |
| --- | --- | --- |
| `DEFAULT_SPEED_LIMIT` | 6 | km/h, the limit unless you set one |
| `LIMIT_MIN`, `LIMIT_MAX` | 1, 20 | km/h, the range of a limit |
| `LIMIT_CONFIRM_ABOVE` | 6 | km/h; a higher limit needs `limitConfirmed` |
| `DEFAULT_MAX_STEP` | 0.5 | km/h per command while ramping |
| `MAX_STEP_MIN`, `MAX_STEP_MAX` | 0.1, 1 | km/h, the range of `maxStep` |
| `RAMP_INTERVAL_MS` | 1500 | at most one speed command this often |
| `STOP_ATTEMPTS` | 3 | how often a Stop or Pause is sent before `stopFailed` |
| `STOP_RETRY_MS` | 300 | the wait between two attempts |
| `WRITE_TIMEOUT_MS` | 5000 | a write without an answer is given up after this |
| `START_MS` | 4500 | the longest `starting` phase without a measured belt |
| `STOP_MAX_MS` | 20000 | the longest `stopping` phase |
| `MOVING_KMH` | 0.3 | the belt counts as moving from this speed |
| `STANDING_KMH` | 0.1 | the belt counts as standing below this speed |

```ts
import { DEFAULT_SPEED_LIMIT, LIMIT_CONFIRM_ABOVE, LIMIT_MAX, LIMIT_MIN } from 'ftms-treadmill';

const slider = document.querySelector('#limit') as HTMLInputElement;
slider.min = String(LIMIT_MIN);
slider.max = String(LIMIT_MAX);
slider.value = String(DEFAULT_SPEED_LIMIT);
slider.addEventListener('change', () => {
  const kmh = Number(slider.value);
  const confirmed = kmh <= LIMIT_CONFIRM_ABOVE || confirm(`Allow up to ${kmh} km/h? Only if you can walk safely at it.`);
  tm.setLimits({ speedLimit: confirmed ? kmh : LIMIT_CONFIRM_ABOVE, limitConfirmed: confirmed });
});
```

## Types from the protocol

These come with the events and `ConnectResult`; they are exported from `ftms-treadmill` as types, and with their parsers
from [`ftms-treadmill/protocol`](#ftms-treadmillprotocol).

### `TreadmillData`

What the treadmill reports; a field is there only if the treadmill sends it. `speed`, `avgSpeed` (km/h), `dist` (m),
`incl` (%), `rampAngle` (°), `elevationGainPos`, `elevationGainNeg` (m), `pace`, `avgPace` (km/min), `kcal`, `kcalPerHour`,
`kcalPerMin`, `hr` (bpm, 0 = none), `met`, `time` (s).

```ts
tm.on('data', d => {
  if (d.speed !== undefined) document.querySelector('#speed')!.textContent = d.speed.toFixed(1);
  if (d.dist !== undefined) document.querySelector('#distance')!.textContent = `${(d.dist / 1000).toFixed(2)} km`;
});
```

### `Features`

`{ machine: number; target: number; machineNames: string[]; targetNames: string[] }`: the FTMS feature bits, and their
names (`machineNames`: what it reports, `targetNames`: what can be set).

### `Range`

`{ min: number; max: number; step: number }`

### `MachineEvent`

`{ kind: 'reset' | 'stopped' | 'paused' | 'safety-key' | 'started' | 'control-lost' }`, `{ kind: 'target-speed'; kmh }`,
`{ kind: 'target-incline'; pct }` or `{ kind: 'other'; op }`. The library already acts on `stopped`, `paused`,
`safety-key` (the ramp ends, `ended` is sent) and `control-lost` (`state.controlLost`).

```ts
tm.on('machineStatus', s => {
  if (s.event?.kind === 'target-speed') console.log(`treadmill now aims for ${s.event.kmh} km/h`);
});
```

### `ControlPointResponse`

`{ requestOp: number; result: number }`: the answer to a command. `result` 1 is success; 2 not supported, 3 invalid
parameter, 4 failed, 5 control not permitted.

## `ftms-treadmill/protocol`

The FTMS bytes on their own, for anyone who drives the treadmill themselves. **Nothing here keeps a belt safe**: no limit,
no ramp, no retried stop. Use `createTreadmill` unless you have a reason not to.

| Export | What |
| --- | --- |
| `FTMS_SERVICE`, `HR_SERVICE`, `DEVINFO_SERVICE` | service UUIDs (`0x1826`, `0x180d`, `0x180a`) |
| `CH`, `DEVINFO_CH` | characteristic UUIDs by name (`CH.control`, `CH.treadmillData`, …) |
| `OP`, `OP_NAMES` | Control Point opcodes and their names |
| `FEAT_MACHINE`, `FEAT_TARGET` | names of the feature bits |
| `cmdRequestControl()`, `cmdStart()`, `cmdStop()`, `cmdPause()` | commands as `Uint8Array` |
| `cmdSetSpeed(kmh)`, `cmdSetInclination(pct)` | commands with a value; throw a `RangeError` outside what FTMS can encode |
| `decodeSetSpeed(bytes)` | the speed in a raw Set Speed, or `null` |
| `parseTreadmillData(dv)` | Treadmill Data → `TreadmillData` (keeps what it read of a short packet) |
| `buildTreadmillData(d)` | the other way round, for simulators and tests |
| `parseHeartRate(dv)` | Heart Rate Measurement → bpm |
| `parseFeatures(dv)`, `parseSpeedRange(dv)`, `parseInclinationRange(dv)` | what the treadmill can do |
| `parseMachineStatus(dv)`, `parseTrainingStatus(dv)`, `parseControlPointResponse(dv)` | what it reports and answers |
| `hex(data)`, `toBytes(data)`, `dataView(bytes)`, `bitNames(value, names)` | helpers for bytes |

```ts
import { cmdSetSpeed, dataView, decodeSetSpeed, hex, parseTreadmillData } from 'ftms-treadmill/protocol';

console.log(hex(cmdSetSpeed(3.5)));           // 02 5e 01
console.log(decodeSetSpeed([0x02, 0x5e, 0x01])); // 3.5
console.log(parseTreadmillData(dataView([0x04, 0x00, 0x5e, 0x01, 0x10, 0x27, 0x00]))); // { speed: 3.5, dist: 10000 }
```

## Recipes

### A complete page

```ts
import { createTreadmill } from 'ftms-treadmill';
import { WebBluetoothAdapter } from 'ftms-treadmill/web-bluetooth';
import { SimulatorAdapter } from 'ftms-treadmill/sim';

const tm = createTreadmill({ speedLimit: 6 });
const $ = (id: string) => document.getElementById(id) as HTMLButtonElement;

function draw() {
  const s = tm.state;
  $('start').disabled = !s.controls.start;
  $('pause').disabled = !s.controls.pause;
  $('stop').disabled = !s.controls.stop;
  $('speed').textContent = s.lastMeasured?.toFixed(1) ?? '–';
}
for (const e of ['data', 'phase', 'target', 'stopFailed', 'disconnected'] as const) tm.on(e, draw);
tm.on('stopFailed', failed => { document.querySelector('#warning')?.toggleAttribute('hidden', !failed); });
tm.on('disconnected', e => { if (e.wasRunning) alert('Connection lost. The belt may still be running!'); });

$('connect').onclick = () => tm.connect(new WebBluetoothAdapter()).then(draw, e => console.log(e));
$('demo').onclick = () => tm.connect(new SimulatorAdapter()).then(draw);
$('start').onclick = () => tm.start();
$('pause').onclick = () => tm.pause();
$('stop').onclick = () => tm.stop();
$('faster').onclick = () => tm.changeSpeed(+0.5);
$('slower').onclick = () => tm.changeSpeed(-0.5);
document.addEventListener('keydown', e => { if (e.key === 'Escape' || e.key === ' ') void tm.stop(); });
```

### A workout

The library drives the belt; the program is yours. Mark the speeds as `'program'`, lock Start while it runs, and end it
on `ended`:

```ts
const steps = [{ kmh: 3, ms: 60_000 }, { kmh: 4.5, ms: 120_000 }, { kmh: 3, ms: 60_000 }];

async function workout(): Promise<void> {
  let over = false;
  const off = tm.on('ended', () => { over = true; });
  tm.setProgramActive(true);
  try {
    if (!(await tm.start())) return;
    for (const step of steps) {
      if (over) return;
      tm.setSpeed(step.kmh, { source: 'program' });
      await new Promise(r => setTimeout(r, step.ms));
    }
    await tm.stop();
  } finally {
    off();
    tm.setProgramActive(false);
  }
}
```

### Tests without a treadmill

The simulator and a fake clock make tests fast and repeatable (here with Vitest; any runner works):

```ts
import { expect, it } from 'vitest';
import { createTreadmill } from 'ftms-treadmill';
import { SimulatorAdapter } from 'ftms-treadmill/sim';

it('never sends more than the limit', async () => {
  const sim = new SimulatorAdapter({ countdownMs: 0, connectDelayMs: 0, writeDelayMs: 0 });
  const tm = createTreadmill({ speedLimit: 4 });
  await tm.connect(sim);
  expect(tm.setSpeed(7)).toBe(4);
  sim.dispose();
});
```

### Node

The core and the simulator run in Node 20 or later; try them with
[`examples/simulator.ts`](../examples/simulator.ts) (`npm run example`, which builds first; running the `.ts` file as it is
needs Node 22.18 or later). For a real
treadmill in Node, write an [adapter](#your-own-adapter) for a Bluetooth library such as `@abandonware/noble`.
