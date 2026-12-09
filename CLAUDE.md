# ftms-treadmill: notes for agents

This library decides what is sent to a real treadmill that a person is standing on. Read [README.md](README.md),
[docs/LIBRARY.md](docs/LIBRARY.md) (design, the promises, packaging, releases) and [docs/API.md](docs/API.md) before changing
code; this file only adds what an agent tends to miss.

[ROADMAP.md](ROADMAP.md) is the public plan of this repository; only the maintainer moves something into *Now*, and a pull
request that finishes or drops a roadmap item updates it. Internal planning (specs across repositories, decisions) is in the
private repository `walkflow-app/meta`, cloned next to this one as `../meta`; never copy internal notes from there into this
public repository without the maintainer agreeing.

## Where it is used

The app [walkflow-app/walkflow](https://github.com/walkflow-app/walkflow) (cloned next to this repository as `../walkflow`)
pins an exact version from npm. A change here reaches the app only after a release and a version bump there. To try it in
the app first: `npm run build` here, `npm link ../ftms-treadmill` in the app.

## Rules

- **The promises in docs/LIBRARY.md → *What the library promises* are the contract.** Each has a test. Code that decides what
  is sent (the list `SAFETY` in `scripts/paths.mjs`: `src/safety/`, `src/protocol/` and the belt files of `src/device/`,
  not the simulator) changes **test first**, and must not weaken a limit, a delay or a stop. Changing a promise is a `safety`
  commit and at least a minor version.
- **The API is a contract too.** Avoid options and names that would have to break later; when unsure, propose in an issue
  or a pull request description before building. Every public change goes into docs/API.md with an example
  (`npm run check:docs` compiles them).
- **You cannot test Bluetooth.** For a change that touches the treadmill, say exactly what to check in the log (hex bytes,
  expected lines). A release with such a change is checked on a real treadmill before it is published.
- **No dependencies.** `tests/architecture.test.ts` enforces the entry points and that nothing outside `src/` is imported.
  Dev-only types the code needs (e.g. `@types/web-bluetooth`) are devDependencies of this repository.
- **English** everywhere in the repository.

## Commands

```bash
npm ci
npm run typecheck && npm run lint && npm test && npm run build   # what CI runs
npm run check:docs                                               # every ts example in README.md and docs/API.md compiles
npm run example                                                  # drives the simulator from start to stop
```

## Commits, pull requests, releases

- One branch and one pull request per change, from `main`; avoid stacked pull requests. The title becomes the squash commit
  and must be a Conventional Commit (`safety`, `feat`, `fix`, …); release-please makes the version and the changelog from it.
- **Push with the branch name**, never `HEAD`: `git push -u origin <branch>` (`-q` and `--force-with-lease` are fine). The
  hook asks for `HEAD`, because it cannot see which branch that is.
- `main` takes changes only through pull requests with CI (`test` and `safety-gate`) green.
- Merging the release pull request creates the tag `v<version>` and a draft release. Publishing the draft runs
  `npm-publish.yml`, which publishes through npm Trusted Publishing (no token). Ask the maintainer before publishing a draft
  that contains `safety` or Bluetooth changes.

## How work is done here

**The whole picture** (the same text is in the `CLAUDE.md` of every repository of walkflow-app; if a rule does not fit it, say so):

- **Goal:** everyone with a treadmill at home can walk every day: free, fun, simple. We collect no data about individual users;
  anonymous statistics to improve the app are fine. Safety is a matter of course, never a reason to stall other work.
- **Flow:** a bug or small fix is an issue; on GitHub an agent builds it (label `agent-ready`), then review, fix and the pipeline's
  merge. A feature has **one** Feature issue, where the maintainer's comment `approved` is the go for all of it; spec, code and
  review are local, without sub-issues: one pull request per repository, reviewed locally, merged by the session after green
  checks (protected files wait for the maintainer's "merge #N"), then one release.
- **Roles:** the maintainer decides direction and does what only a person can. The **PM** (the planning agent the maintainer works
  with) owns every open item, plans and builds features in a session, looks at `stuck` first and prepares releases. A Builder on
  GitHub builds one issue and decides a small gap itself. Reviewers answer `OK`, `OK with remarks`, `changes needed` or
  `blocking` (a real defect only).
- **Belt code** (`SAFETY` in `scripts/paths.mjs`): test first, never weaken a limit, a delay or a stop, reviewed by the safety
  reviewer, label `needs-hardware`. Everything else is ordinary work, also when it lies nearby.
- **The treadmill:** one guided session by the maintainer per release, only if belt code or a `needs-hardware` item is in it,
  then one `/hardware-ok` on the release pull request after the last merge. Never per task or per merge.
- **Stop list** (only these wait for the maintainer): approving a feature; scope, non-goals, what a person sees; a new runtime
  dependency; data that leaves the device or a new third party; money or an account; the treadmill and `/hardware-ok`; facts only
  the maintainer has; secrets, settings, rulesets; publishing; the rules themselves (`CLAUDE.md`, `.claude/`, workflows, gates).
- **Handing back:** for a stop-list item the label `needs-maintainer` and a line `Stop: <item>`; anything else is yours to decide,
  or `stuck` (the pipeline's label; the PM looks). A material spec gap: a `Spec gap:` comment with a proposal and `Stop:`.
- **A rule that does not fit:** follow the principles as far as you can, and write the rule with a proposed change under
  **Process notes** in your pull request or last comment. Never loosen a rule in your own run.

**In this repository:** belt code is the list `SAFETY` in `scripts/paths.mjs` (one list: the safety gate, the pipeline, the release
gate and `review-model.sh` read it; a change to a promise in docs/LIBRARY.md is a `safety` commit and is merged by the maintainer, not by the pipeline). The check on a treadmill comes
before **publishing** to npm, once per release: `npm-publish.yml` stops until every pull request with belt code since the last
release has a `/hardware-ok` from the maintainer, or one is on the release pull request (`scripts/release-gate.mjs`). The agent
pipeline merges like in walkflow once the repository variable `AGENT_PIPELINE` is `on` (the maintainer's setting), and only the
maintainer publishes.

- **New API or behaviour starts as a spec** in the private repository `meta` (`../meta/specs/NNNN-name/`, a session started
  there; this repository has no `docs/specs/`); code starts once the maintainer approved the
  Feature issue (a comment `approved`; it carries the spec), or set a spec without a Feature issue to `accepted`.
- **Before opening a pull request**: agent `safety-reviewer` for anything in `src/device/`, `src/safety/` or `src/protocol/`;
  agent `api-reviewer` for anything exported or documented in docs/API.md. Fix what they find, or say in the pull request why not.
  Local reviewers run with another model than the one that wrote the change: written with Opus, the reviewer runs with Sonnet, and
  the other way round; when that is unclear, Opus for safety code or big changes, else Sonnet.
  On GitHub one review runs, with Sonnet. **Reviewed locally means no review on GitHub:** once the reviewers that apply have run
  and their findings are fixed, the last commit of the branch carries the line `Local-Review: done` in its message (with nothing
  left to commit: `git commit --allow-empty -m "chore: local review done" -m "Local-Review: done"`). Never add it without that
  review; a later commit without it is reviewed on GitHub again. The line is trusted:
  nothing checks that a review ran.
- **Before a session merges a pull request:** `node scripts/agent-pipeline.mjs protected <pr>`. It exits 0 only when nothing in it
  waits for the maintainer (the rules themselves, a removed test, the labels `hold` and
  `needs-maintainer`); for belt code it says to bring the branch up to date first.
- **"release"**: skill `release` (stops before publishing until the treadmill checks are confirmed; brings the new version into the app afterwards).
- **On GitHub:** `agent-review.yml` runs the reviewers on every new pull request and posts their verdicts (comment
  `@claude review` to run it again); `claude.yml` takes on `@claude …` requests and issues labelled `agent-ready`, belt code
  included (test first, reviewed). Both only work on branches and pull requests; with `AGENT_PIPELINE` on, `agent-pipeline.yml`
  (every 15 minutes and after each review, CI or fix) merges what is reviewed, green and up to date, `agent-fix.yml` fixes remarks,
  failing checks and conflicts, and `dispatch.yml` starts the tasks of an approved Feature (older ones; new features have no sub-issues). Only the rules themselves
  (`needs-maintainer`) wait for the maintainer, everything else stuck gets `stuck` for the PM. Until then the PM or the maintainer merges. Scheduled: `docs-check.yml` (monthly,
  an issue "Docs out of date"). New issues from
  outside: `triage.yml` (labels and one comment, never `agent-ready`).

## Never without being asked

Run `npm publish`, force-push, merge with `--admin`, change repository settings, rulesets, secrets or the Trusted Publisher,
or delete releases, tags or branches other than your own.
