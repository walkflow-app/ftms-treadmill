# ftms-treadmill: design

The treadmill control of [Walkflow](https://github.com/walkflow-app/walkflow), as a library of its own with a defined API:
the app only draws, and the control is released, versioned and tested on its own. Short introduction for users:
[README](../README.md); every function with an example: [API.md](API.md). "The app" below means Walkflow, the first user of the library; its side is in Walkflow's
[docs/ARCHITECTURE.md](https://github.com/walkflow-app/walkflow/blob/main/docs/ARCHITECTURE.md).

## Why

- **One place for what moves the belt.** The safety rules were pure and tested (`core/safety`), but the order of the
  steps around them (ask for control, set the start speed, start; stop urgently and again; end the ramp when the treadmill
  refuses a speed) lived in the app's `ui/live/belt.ts`, `live-data.ts`, `speed-controls.ts` and `connection.ts`. Now it is
  behind an API that the UI cannot get around.
- **A stable version to work against.** The app pins a version of the library that was checked on a real treadmill. A UI
  change cannot change how the belt is driven.
- **Usable by others.** An FTMS treadmill control with a speed limit, a ramp and a reliable stop, for any page or Node program.

## What goes in, what stays

| In the library | Stays in the app |
| --- | --- |
| FTMS parsers and commands (`protocol/ftms.ts`) | Texts and languages (`i18n`), units |
| The facade (`device/treadmill.ts`); Bluetooth client, write queue, timeout (`device/ble.ts`) | Storage of limit, step, presets, disclaimer (the storage keys; Walkflow's `src/core/safety/`) |
| Simulator (`device/sim.ts`) | Workouts, routes, the program runner, history, export |
| Speed limit, ramp, governor, standstill (`safety/safety.ts`) | The disclaimer and the confirmation above 6 km/h |
| Incline range and clamping (`safety/incline.ts`) | Banner, buttons, figures, chart (drawn from the library's state); the banner's fading and timings |
| Belt phase (`safety/belt-phase.ts`) and which buttons may be used (`controlAvailability`) | Speed presets (they end in `setSpeed`) |
| Start, stop, pause and their order (`device/belt-commands.ts`) | Experiment console screen |
| Reading what the treadmill reports (`device/reports.ts`; recording stays in the app) | Wake lock, background, desktop shell |
| The check of raw console commands (`checkConsoleCommand`) | |

The library has **no DOM, no storage, no texts and no network** besides Bluetooth. It knows nothing about workouts or routes:
a program drives it through the same API as a button.

## API

The whole API, with an example for each part, is in [API.md](API.md). In short: `createTreadmill(options)` makes one
object that owns everything that drives the belt; `connect(adapter)` gives it a treadmill (Web Bluetooth, the simulator
or an adapter of your own); `start`, `stop`, `pause`, `setSpeed`, `setIncline` drive it; `state` and the events say
what it does. The sections below explain the parts whose reasons are not obvious from the signatures.

The adapter is given to `connect`, not to `createTreadmill`: one Treadmill keeps its limits across connections, to a real
treadmill or the demo.

### Belt phase and controls

The library says **what the belt does**, the app decides **how that looks**. `belt-banner.ts` used to do both: it knew that a
start was sent and the treadmill still counts down, and it also computed how strong the green or red is. The first part is
control (the Start button stays locked during the countdown, so nobody starts twice), the second is design. They are split:
`safety/belt-phase.ts` in the library, `ui/live/belt-banner.ts` in the app.

| `state.belt` | Means |
| --- | --- |
| `unknown` | connected, nothing reported yet |
| `starting` | Start was sent, the belt does not move yet (until it is measured at 0.3 km/h or more, at most `START_MS`) |
| `running` | the belt moves |
| `stopping` | Stop or Pause was sent, or the treadmill reported a stop, and the belt still moves |
| `standing` | the belt stands (below 0.1 km/h) |

`state.controls` is `controlAvailability` of today: Start is locked while the belt may be running, a start is under way or a
program runs; Pause is there while the belt may be running; **Stop is there whenever the treadmill is connected**, and
nothing in the library takes it away. The app's buttons follow `controls` and add nothing of their own.

The banner in the app follows `state.belt` and keeps its own look: the fading green, the red that gets stronger as the belt
slows down, how long it stays after the belt stands, and its texts. A change to the banner is an app change, not a library
release; the API knows no opacity.

`program` in the availability (Start locked while a program runs) is told by the app, which owns programs:
`tm.setProgramActive(active: boolean)`.

### Standstill

The library watches for a belt that stands still while a speed is wanted (only 0 km/h for 8 seconds, e.g. stopped with the
remote or the safety key without a Machine Status). Then it forgets the ramp, so nothing starts the belt again, and sends
`ended` with `standstill`.

The API only says **where a speed came from** (`source`), never whether the standstill is watched: that is the library's
decision and can change without a new API. In 0.x it does what the app does today and watches only speeds with
`source: 'program'`, and only while `setProgramActive(true)` is set. Watching every speed while the belt should run is planned as a `safety` change of its own after that,
tested on a real treadmill; the app does not have to change for it.

### Notices instead of texts

The library knows no language. What it finds or what goes wrong it sends as a code with its values, and the app turns each
code into text in its languages (Walkflow: `ui/live/treadmill-text.ts`). Switching over `code` lets TypeScript check that
every code has a text; `tests/architecture.test.ts` checks that the library imports nothing outside its own folder.

The codes are in `src/protocol/notice.ts`; each one with its values and an example: [API.md, Notices](API.md#notices).

| Group | Codes |
| --- | --- |
| Connecting | `device`, `device-info`, `not-subscribable`, `features`, `controllable`, `features-unreadable`, `speed-range`, `speed-range-unreadable`, `incline-range`, `incline-range-unreadable`, `heart-rate` |
| Writing | `write-dropped`, `write-failed` (with `no-gatt`, `not-connected`, `write-timeout` or the message of another error) |
| Governor | `no-allowed-speed`, `speed-held-until-moving`, `ramp-aborted` |
| Console (returned by `checkConsoleCommand`) | `console-bad-bytes`, `console-set-speed-length`, `console-over-limit`, `console-jump`, `console-too-soon`, `console-heart-rate` |
| Start, stop and limits (the facade) | `start-speed-failed`, `start-belt-moving`, `speed-refused`, `limit-lowered`, `limit-unconfirmed` (see below) |

The app has four codes of its own in the same style, for the limit it stores and edits (`src/core/safety/limit-settings.ts`:
`limit-not-a-number`, `limit-out-of-range`, `limit-stored-unconfirmed`, `limit-legacy-not-adopted`); the library never sends them.

Control lost and a standstill are not notices: the first is a Machine Status (`machineStatus` event), the second an `ended` reason.

Only `connect` throws, with the adapter's own error (no device chosen, no FTMS), or a `TreadmillError` (`superseded` when a
newer `connect()` took over meanwhile, `not-connected` when `disconnect()` was called or the connection was lost before it was
ready). A failed write is a `TreadmillError`
(`no-gatt`, `not-connected`, `write-timeout`; `superseded` is only thrown by `connect`), which the library catches itself and reports as `write-failed`. Machine Status and
Control Point answers stay what the protocol says (`MachineEvent`, `ControlPointResponse`); the app describes them in its
language. The `log` event carries protocol lines only (bytes sent, an answer that could not be read).

### Speed limit above 6 km/h

A limit above `LIMIT_CONFIRM_ABOVE` (6 km/h) only counts when a person said yes to it. The app asks (the dialog with the
risk) and stores the yes with the value, as it does today. The library does not ask anybody, but it insists on being told:
`speedLimit` above 6 km/h without `limitConfirmed: true` (in `createTreadmill` or `setLimits`) is not taken. The library
uses 6 km/h instead and sends `{ code: 'limit-unconfirmed', requested, applied }`, so the app can say so.

This is not a lock: whoever uses the library can write `true`. It makes the step explicit, so that it shows in the code and
in a review and cannot happen by mistake (a broken stored value, a typo, a slider out of range). The flag is in the API from
the start because adding it later would break every caller; loosening it later would not.

`limitConfirmed` belongs to the value it was given with: `setLimits({ speedLimit: 8 })` without the flag is again 6 km/h.
Lowering the limit never needs it.

## What the library promises

These are the safety rules of today, written as the library's contract. Each one has a test in the library, and a change to
one of them is a `safety` commit and at least a minor version.

1. Nothing above `speedLimit` (or the device maximum, whichever is lower) is ever sent, also not through `sendRaw`.
   A `speedLimit` above 6 km/h counts only with `limitConfirmed: true`, otherwise it is 6 km/h.
2. The speed changes by at most `maxStep` per command and not more often than every `RAMP_INTERVAL_MS`, counted from when
   the previous command was written; a raw Set Speed counts like a step of the ramp, and one that could not be written does not
   count. One exception: a lowered limit is sent in one command when (a) it is lowered
   to a value at or below the last command (an ordinary step down for the belt, no reading needed), or (b) two readings at
   least 1 s apart show the belt above the new limit. A second exception to the exception: a lowered limit is not sent
   while the wait after a stop lasts (promise 7), because a Set Speed to a belt that coasts down may start it again on
   some treadmills (the open hardware question of #25). A held target still comes down; without one the limit does not become
   the target, so a belt started on the treadmill later is not ramped up to it, and it is sent to a belt that runs again without
   having stood once that belt is above it. The wait ends when the belt is seen
   standing (readings below `STANDING_KMH`, at least `CONFIRM_MS` apart, none above in between) or running again (three or
   more readings at or above `MOVING_KMH` over at least 3 s, none lower than the one before, the latest at least 0.5 km/h
   above the first); a Machine Status `started` alone ends nothing.
3. Before Start the lowest allowed speed is set, so a treadmill does not run up to the speed it last had. If that speed
   could not be set (the write failed, the limit leaves no allowed speed, or the treadmill refused it), no Start is sent:
   `start()` returns `false` with `start-speed-failed`. A treadmill that does not answer within a second (`SPEED_ANSWER_MS`) is let through, so one that gives no
   answer to Set Speed delays Start by up to 1 s. Only the answer to that write counts, not an earlier or a raw one.
   `start()` on a belt measured moving (a reading up to 5 s old, or an older one while the belt counts as started) sends nothing (`start-belt-moving`), so the belt is never dropped to the lowest
   speed in one step. After Start the speed asked for last on this connection (chosen while standing, or the one before a
   stop or pause) is ramped up to from there, once the belt moves. A treadmill that reports its start countdown (Training Status `Pre-Workout`,
   `0e`) ignores speed commands during it though it reports a speed: until another training status comes, or for at most
   8 s (`COUNTDOWN_MAX_MS`) after the `0e`, the belt does not count as moving, so no ramp step goes out. After a `start()`
   this holds also when the treadmill reported the start speed (within 0.1 km/h) before its `0e`, as long as no faster speed was sent or
   reported. This only holds back.
4. Stop and Pause go out ahead of everything queued, end a Start that is still being sent, ask for control first if it was
   lost (a Stop refused for missing control counts as lost: the next Stop asks first), and are sent up to `STOP_ATTEMPTS` times. A raw
   Stop or Pause in the console is one of them. `start()` does not take over while a Stop or Pause is being sent: it sends
   nothing and returns `false`. `state.stopFailed` is true from the first attempt that failed while connected, and false
   again once one went through.
5. A refused Stop on a belt that moves or, with no reading yet, was started sets `stopFailed`; a refused speed ends the ramp.
6. A write that gets no answer is given up after `WRITE_TIMEOUT_MS`, so it cannot hold back a Stop.
7. When the treadmill stops by itself (button, safety key) or the belt stands still while a speed is wanted (see
   [Standstill](#standstill)), the ramp is forgotten (a step of it still waiting to be written is withdrawn) and `ended`
   is sent. `ended` comes once per run of the belt: the
   treadmill reporting a stop the app already made forgets the ramp again but tells no second end; a start, the belt
   moving again, a program that begins or a new connection opens a new run.
   After a stop of any kind the belt coasts down, and the governor sends nothing (no ramp step, no lowered limit) during
   that wait. A stop at the treadmill is learned from its Machine Status only 4 to 8 s after the press; the Training Status
   `Post-Workout` (`0f`), which the sPad 500 reports about a second after any stop, starts the same wait at once (the ramp
   is forgotten, no `ended` and no phase change yet: those wait for the Machine Status). Whether `0f` comes in other cases is
   not known, so a wait that only `0f` started ends by itself after `HINT_WINDOW_MS` (10 s) if no stop report, no Stop sent
   by the app and no standing belt came meanwhile: it ends like a new run, and a lower speed and a lowered limit go out again.
   The wait after a stop that was sent or reported has no time limit, and a `0f` that arrives while such a wait runs
   (the echo after every stop of the app) changes nothing. A wrong guess never makes the belt faster.
   A speed asked for meanwhile is held (`speed-held-until-moving`).
   The wait ends when the belt is seen standing
   (readings below `STANDING_KMH` at least `CONFIRM_MS` apart, none above in between), when it is seen running again (three
   or more readings at or above `MOVING_KMH` over at least 3 s, none lower than the one before, the latest at least
   0.5 km/h above the first), or when a new run begins (`start()` or a raw Start once it went out, with no stop sent or
   reported while it was written, or a new connection). A Machine Status `started` alone does not end it. If the belt keeps
   running although the stop was sent (every Stop attempt failed, or a late `stopped`), no such evidence comes: the wait
   lasts until the next start, and a lowered limit is not sent then either, because a Set Speed during the coast-down may
   start the belt again on some treadmills (the open hardware question of #25). That case is named here on purpose.
8. No method throws during a session (only `connect`); a failed command is `false` plus a notice.

## Packaging

- **Its own repository** ([walkflow-app/ftms-treadmill](https://github.com/walkflow-app/ftms-treadmill)), published to
  npm as `ftms-treadmill`. Until 0.1.1 it lived in Walkflow's repository as the workspace `packages/ftms-treadmill`; that
  history came along. ES modules only, no dependencies; built with `tsc` into `dist/` (`npm run build`). Imports name
  their `.ts` files and the build turns them into `.js`, so the published files run in Node as they are.
- **Entry points:** `ftms-treadmill` (core, pure, runs in Node), `/web-bluetooth` (the browser adapter), `/sim`
  (simulator), `/protocol` (FTMS parsers and commands for anyone who wants only those). Nothing else is exported.
- **Types:** the declarations (`dist/*.d.ts`) come with the package. The Web Bluetooth types (`@types/web-bluetooth`) are
  needed only to build it, and only in `src/device/web-bluetooth.ts`; the published declarations do not use them, so users
  need nothing extra.
- **Rules** (`tests/architecture.test.ts`): the library imports nothing outside `src/` and no package; only its Web
  Bluetooth adapter touches the browser; no import cycles; exactly the four entry points are exported; every test sits next
  to its code.
- **Walkflow** pins an exact version from npm. A change here reaches the app only after a release; to try it in the app
  before that, `npm run build` here and `npm link ../ftms-treadmill` in Walkflow.
- **Releases:** release-please keeps a release pull request (version from the Conventional Commit titles, `CHANGELOG.md`).
  Merging it creates the tag `v<version>` and a draft release. Before publishing the draft, check a version with changes
  to the belt on a real treadmill (Walkflow's [HARDWARE-TESTS.md](https://github.com/walkflow-app/walkflow/blob/main/HARDWARE-TESTS.md)).
  Publishing it starts `.github/workflows/npm-publish.yml`: tests, a check that the tag matches the version, the build,
  `npm publish` with provenance. No token: npm trusts that workflow (Trusted Publishing, set in the package settings on
  npmjs.com: GitHub Actions, `walkflow-app/ftms-treadmill`, `npm-publish.yml`, no environment).
- **Static analysis:** `npm run lint` runs [oxlint](https://oxc.rs/docs/guide/usage/linter) with type information
  (`--type-aware`, built on TypeScript 7, which typescript-eslint cannot use) and [knip](https://knip.dev) (unused
  files, exports and dependencies), in CI. The rules are in `.oxlintrc.json`; above all no promise may be left
  unhandled (a forgotten `await` on `stop()`). A rule that is wrong for one line is switched off on that line with the
  reason (`oxlint-disable-next-line … -- why`), for example the epoch checks in `belt-commands.ts`, which other calls
  change while one awaits. GitHub's CodeQL (default setup, extended queries) checks the code and the workflows for
  security problems on every push and pull request.
- **Documentation:** the `Treadmill` interface, its options, state and events describe every member in a comment that
  editors show (`tests/docs.test.ts` checks it). [API.md](API.md) covers every export (`tests/docs.test.ts` fails when something new is not in it),
  and every `ts` example in it and in the README compiles against the sources (`npm run check:docs`, in CI).
  `examples/simulator.ts` runs in CI after the build, against the built package.
- **Version 0.x** until the API has been used for a while; then 1.0.
