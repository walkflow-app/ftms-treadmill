import { describe, expect, it } from 'vitest';
// @ts-expect-error plain script without types, also run by node in CI
import { bumpProblem, checkFix, classify, decide, failedFixRuns, headAge, holdLabel, LIMITS, marker, parseVerdict, quiet, resolveMember, reviewEvent, reviewedLocally, REQUIRED_CHECKS, sessionMerge, REVIEWER, WRITER } from '../scripts/agent-pipeline.mjs';
// @ts-expect-error plain script without types, also run by node in CI
import { confirms, owners, releaseGate } from '../scripts/release-gate.mjs';

const HEAD = 'h'.repeat(40);
const OLD = 'o'.repeat(40);
const TITLE = 'fix(routes): keep the name';
type Verdict = 'OK' | 'OK with remarks' | 'changes needed' | 'blocking';
const STATES = { OK: 'APPROVED', 'OK with remarks': 'COMMENTED', 'changes needed': 'CHANGES_REQUESTED', blocking: 'CHANGES_REQUESTED' };
const review = (verdict: Verdict, model = 'opus', sha = HEAD, title = TITLE) => ({
  user: REVIEWER, userType: 'Bot', state: STATES[verdict], commitId: sha, submittedAt: '2026-11-16T10:00:00Z',
  body: `Summary\n\nAgent review: ${verdict}\n\n${marker('agent-review', { sha, model, verdict, title })}`,
});
const fixDone = (sha: string, mode: string) => ({ user: WRITER, body: `Fixed\n${marker('agent-fix', { sha, mode })}` });

interface File { filename: string; previous_filename?: string; status?: string; additions?: number; deletions?: number; patch?: string }
interface Since { base: string; status: string; files: File[] }
interface State {
  pipeline: boolean;
  pr: {
    number: number; draft: boolean; headRef: string; headSha: string; headRepo: string; repo: string;
    author: { login: string; type: string }; authorAssociation: string; title: string; labels: string[];
  };
  files: File[];
  issueAuthors: string[];
  reviews: (ReturnType<typeof review> | { user: string; body: string; commitId: string; state: string })[];
  comments: { user: string; body: string }[];
  checks: Record<string, string>;
  mergeable: string;
  behindBy: number;
  sinceReviewed: Since | null;
  running: { review: boolean; fix: boolean };
  humanChangesRequested: boolean;
  holdResetAt: string | null;
  mergedToday: number;
  headAgeHours: number;
  failedFixes: number;
  headKicked: boolean;
  reviewFailed: boolean;
  localReview: boolean;
  bumpProblem?: string | null;
}

/** A pull request that is reviewed OK, green and mergeable; each test changes one thing */
function state(change: (s: State) => void = () => {}) {
  const s: State = {
    pipeline: true,
    pr: {
      number: 7, draft: false, headRef: 'fix/name', headSha: HEAD, headRepo: 'walkflow-app/ftms-treadmill', repo: 'walkflow-app/ftms-treadmill',
      author: { login: 'someone', type: 'User' }, authorAssociation: 'OWNER', title: TITLE, labels: [],
    },
    files: [{ filename: 'examples/simulator.ts', status: 'modified', additions: 3, deletions: 1 }],
    issueAuthors: [],
    reviews: [review('OK')],
    comments: [],
    checks: { test: 'success', 'safety-gate': 'success' },
    mergeable: 'MERGEABLE',
    behindBy: 0,
    sinceReviewed: null,
    running: { review: false, fix: false },
    humanChangesRequested: false,
    holdResetAt: null,
    mergedToday: 0,
    headAgeHours: 1,
    failedFixes: 0,
    headKicked: false,
    localReview: false,
    reviewFailed: false,
  };
  change(s);
  return decide(s);
}
const safetyFiles = [{ filename: 'src/safety/safety.ts', status: 'modified', additions: 2, deletions: 2 }];

describe('agent pipeline: the verdict', () => {
  it('reads the last verdict of a summary', () => {
    expect(parseVerdict('x\nAgent review: OK')).toBe('OK');
    expect(parseVerdict('Agent review: **OK with remarks**')).toBe('OK with remarks');
    expect(parseVerdict('safety: OK\nAgent review: changes needed')).toBe('changes needed');
    expect(parseVerdict('Agent review: blocking. Then Agent review: OK')).toBe('OK');
    expect(parseVerdict('no verdict')).toBeNull();
  });

  it('turns it into a review state', () => {
    expect(reviewEvent('OK')).toBe('APPROVE');
    expect(reviewEvent('OK with remarks')).toBe('COMMENT');
    expect(reviewEvent('changes needed')).toBe('REQUEST_CHANGES');
    expect(reviewEvent('blocking')).toBe('REQUEST_CHANGES');
  });

  it('never calls claude.yml from its own texts, and the text of an agent carries no marker', () => {
    expect(quiet('comment @claude review or @Claude fix')).not.toMatch(/@claude/i);
    expect(quiet(marker('agent-review', { verdict: 'OK' }))).not.toContain('<!--');
  });
});

describe('agent pipeline: who is a member', () => {
  const yes = () => true;
  const no = () => false;
  const broken = () => { throw new Error('API down'); };
  it('keeps an association that already says member, without asking', () => {
    for (const a of ['OWNER', 'MEMBER', 'COLLABORATOR']) expect(resolveMember('x', a, broken)).toBe(a);
  });
  it('asks the organisation when the association says outside (a private membership shows as CONTRIBUTOR)', () => {
    expect(resolveMember('maintainer', 'CONTRIBUTOR', yes)).toBe('MEMBER');
    expect(resolveMember('maintainer', 'NONE', yes)).toBe('MEMBER');
  });
  it('stays outside when the organisation says no', () => {
    expect(resolveMember('stranger', 'CONTRIBUTOR', no)).toBe('CONTRIBUTOR');
    expect(resolveMember('stranger', 'FIRST_TIME_CONTRIBUTOR', no)).toBe('FIRST_TIME_CONTRIBUTOR');
  });
  it('does not ask for a login that is not known (a deleted account)', () => {
    expect(resolveMember(undefined, 'NONE', broken)).toBe('NONE');
    expect(resolveMember(null, 'NONE', broken)).toBe('NONE');
  });
});

describe('agent pipeline: the files', () => {
  it('finds safety paths and protected paths, also under the old name of a rename', () => {
    expect(classify(safetyFiles).safety).toBe(true);
    expect(classify([{ filename: 'examples/x.ts', previous_filename: '.github/workflows/ci.yml', status: 'renamed' }]).protected).toEqual(['.github/workflows/ci.yml']);
    for (const f of ['CLAUDE.md', 'package.json', 'scripts/safety-gate.mjs', 'tests/architecture.test.ts', 'docs/LIBRARY.md'])
      expect(classify([{ filename: f }]).protected).toEqual([f]);
    expect(classify([{ filename: 'examples/simulator.ts' }]).protected).toEqual([]);
  });

  it('belt code is not protected: the pipeline merges it after two reviews (meta process/flow.md)', () => {
    for (const f of ['src/device/treadmill.ts', 'src/safety/safety.ts', 'src/protocol/ftms.ts', 'src/device/web-bluetooth.ts'])
      expect(classify([{ filename: f }])).toMatchObject({ safety: true, trust: false, protected: [] });
    for (const f of ['src/index.ts', 'src/sim.ts', 'README.md', 'examples/simulator.ts']) expect(classify([{ filename: f }])).toMatchObject({ safety: false, trust: false });
  });

  it('fails closed when the API cannot list all files', () => {
    expect(classify(Array.from({ length: 3000 }, (_, i) => ({ filename: `examples/f${i}.ts` }))).protected).toHaveLength(1);
  });

  it('never pushes a fix that reaches a protected file, whatever its name', () => {
    expect(checkFix(['examples/a.ts']).ok).toBe(true);
    expect(checkFix(['examples/a.ts', '.github/workflows/agent-fix.yml']).ok).toBe(false);
    expect(checkFix(['scripts/é.mjs']).ok).toBe(false);
    for (const f of ['.npmrc', '.husky/pre-commit', 'knip.json']) expect(checkFix([f]).ok).toBe(false);
    for (const f of ['.gitattributes', '.gitignore', 'README.md', 'src/device/treadmill.ts', 'examples/simulator.ts']) expect(checkFix([f]).ok).toBe(true);
  });
});

describe('agent pipeline: what happens next', () => {
  it('merges a reviewed, green, mergeable pull request', () => {
    expect(state()).toMatchObject({ action: 'merge', sha: HEAD });
  });

  it('does nothing when switched off, for drafts, forks, release and Dependabot, outsiders and other bots', () => {
    expect(state(s => { s.pipeline = false; }).action).toBe('skip');
    expect(state(s => { s.pr.draft = true; }).action).toBe('skip');
    expect(state(s => { s.pr.headRepo = 'someone/walkflow'; }).action).toBe('skip');
    expect(state(s => { s.pr.headRef = 'release-please--branches--main'; }).action).toBe('skip');
    // The release pull request only gets its checks started, it is never merged by an agent
    expect(state(s => { s.pr.headRef = 'release-please--branches--main'; s.pr.author = { login: 'github-actions[bot]', type: 'Bot' }; s.checks = {}; }).action).toBe('kick');
    expect(state(s => { s.pr.headRef = 'release-please--branches--main'; s.pr.author = { login: 'github-actions[bot]', type: 'Bot' }; }).action).toBe('skip');
    expect(state(s => { s.pr.headRef = 'dependabot/npm_and_yarn/x'; }).action).toBe('skip');
    expect(state(s => { s.pr.authorAssociation = 'CONTRIBUTOR'; }).action).toBe('skip');
    expect(state(s => { s.pr.author = { login: 'other[bot]', type: 'Bot' }; }).action).toBe('skip');
    expect(state(s => { s.pr.labels = ['hold']; }).action).toBe('skip');
    expect(state(s => { s.pr.labels = ['needs-maintainer']; }).action).toBe('skip');
  });

  it('takes pull requests of the writer app, unless their issue came from outside', () => {
    expect(state(s => { s.pr.author = { login: WRITER, type: 'Bot' }; s.pr.authorAssociation = 'NONE'; }).action).toBe('merge');
    expect(state(s => { s.pr.author = { login: WRITER, type: 'Bot' }; s.issueAuthors = ['NONE']; }).action).toBe('hold');
  });

  it('hands protected files to the maintainer, whatever the review says', () => {
    const d = state(s => { s.files.push({ filename: '.github/workflows/agent-pipeline.yml', status: 'modified' }); });
    expect(d.action).toBe('hold');
    expect(d.reason).toContain('.github/workflows/agent-pipeline.yml');
  });

  it('waits while a review or a fix runs; leaves it alone when a person requested changes; holds after a failed fix', () => {
    expect(state(s => { s.reviews = []; s.running.review = true; }).action).toBe('wait');
    expect(state(s => { s.running.fix = true; }).action).toBe('wait');
    expect(state(s => { s.humanChangesRequested = true; }).action).toBe('skip');
    // One retry: the first failed fix run is tried again, the second parks the pull request as stuck
    expect(state(s => { s.failedFixes = 1; }).action).toBe('merge');
    const second = state(s => { s.failedFixes = 2; });
    expect(second.action).toBe('hold');
    expect(holdLabel(second)).toBe('stuck');
  });

  it('starts the checks of a pull request claude.yml opened with the workflow token', () => {
    const fromClaude = (change: (s: State) => void = () => {}) => state(s => {
      s.pr.author = { login: 'github-actions[bot]', type: 'Bot' }; s.pr.headRef = 'claude/issue-12'; s.checks = {}; change(s);
    });
    expect(fromClaude()).toMatchObject({ action: 'kick', sha: HEAD });
    expect(fromClaude(s => { s.checks = { test: 'success', 'safety-gate': 'success' }; }).action).toBe('merge');
    expect(fromClaude(s => { s.pr.headRef = 'other'; }).action).toBe('skip');
  });

  it('kicks when the required checks are missing, whatever other workflows ran, and once one has started it waits', () => {
    const fromClaude = (change: (s: State) => void) => state(s => {
      s.pr.author = { login: 'github-actions[bot]', type: 'Bot' }; s.pr.headRef = 'claude/issue-12'; s.checks = {}; change(s);
    });
    // CodeQL and the like are not in `checks`, which holds only the required ones: the old test asked "did any workflow run"
    expect(fromClaude(() => {}).action).toBe('kick');
    expect(fromClaude(s => { s.checks = { test: 'pending' }; }).action).toBe('wait');
    expect(fromClaude(s => { s.checks = { 'safety-gate': 'success' }; s.reviews = []; }).action).toBe('wait');
  });

  it('starts a review that failed once, and never the same head twice', () => {
    const failed = (change: (s: State) => void = () => {}) => state(s => { s.reviews = []; s.reviewFailed = true; change(s); });
    expect(failed()).toMatchObject({ action: 'kick', sha: HEAD });
    // Whoever the author is: it is the review that failed, not the checks
    expect(failed(s => { s.pr.author = { login: 'someone', type: 'User' }; s.pr.headRef = 'claude/issue-9'; }).action).toBe('kick');
    // A kick that did not help is not repeated: the clock runs out and the pull request is stuck
    expect(failed(s => { s.headKicked = true; }).action).toBe('wait');
    expect(failed(s => { s.headKicked = true; s.headAgeHours = LIMITS.staleHours + 1; }).action).toBe('hold');
    // A review that is running, or a review of the head that is there, is left alone
    expect(failed(s => { s.running.review = true; }).action).toBe('wait');
    expect(state(s => { s.reviewFailed = true; }).action).toBe('merge');
  });

  it('solves the conflict first: a pull request with a conflict starts no workflow, so a kick cannot help it', () => {
    const conflicting = (change: (s: State) => void = () => {}) => state(s => {
      s.pr.author = { login: 'github-actions[bot]', type: 'Bot' }; s.pr.headRef = 'claude/issue-12'; s.checks = {}; s.mergeable = 'CONFLICTING'; change(s);
    });
    expect(conflicting()).toMatchObject({ action: 'fix', mode: 'conflict', sha: HEAD });
    // Also when the head already is a kick that started nothing (the conflict is why)
    expect(conflicting(s => { s.headKicked = true; })).toMatchObject({ action: 'fix', mode: 'conflict' });
    // One try only; after it a person looks
    expect(conflicting(s => { s.headKicked = true; s.comments = [fixDone(HEAD, 'conflict')]; }).action).toBe('hold');
    // GitHub says UNKNOWN for a while after main moved: the conflict is not known yet, so wait, never park for the checks
    expect(conflicting(s => { s.headKicked = true; s.mergeable = 'UNKNOWN'; })).toMatchObject({ action: 'wait' });
    expect(conflicting(s => { s.headKicked = true; s.mergeable = 'UNKNOWN'; s.headAgeHours = LIMITS.staleHours + 1; }).action).toBe('hold');
    // Without the conflict the kick is as before
    expect(conflicting(s => { s.mergeable = 'MERGEABLE'; }).action).toBe('kick');
  });

  it('never kicks the same head twice: a kick that started nothing is left for a person', () => {
    const fromClaude = (change: (s: State) => void) => state(s => {
      s.pr.author = { login: 'github-actions[bot]', type: 'Bot' }; s.pr.headRef = 'claude/issue-12'; s.checks = {}; s.headKicked = true; change(s);
    });
    expect(fromClaude(() => {}).action).toBe('hold');
    expect(fromClaude(s => { s.pr.labels = ['needs-maintainer']; }).action).toBe('skip');
    expect(state(s => { s.pr.headRef = 'release-please--branches--main'; s.pr.author = { login: 'github-actions[bot]', type: 'Bot' }; s.checks = {}; s.headKicked = true; }).action).toBe('skip');
  });

  it('starts the checks of a pull request labelled for the maintainer too: he cannot merge without them', () => {
    const labelled = (change: (s: State) => void = () => {}) => state(s => {
      s.pr.author = { login: 'github-actions[bot]', type: 'Bot' }; s.pr.headRef = 'claude/issue-12'; s.pr.labels = ['needs-maintainer']; s.checks = {}; change(s);
    });
    expect(labelled()).toMatchObject({ action: 'kick', sha: HEAD });
    // With the checks started it stays the maintainer's, and it is never merged
    expect(labelled(s => { s.checks = { test: 'success', 'safety-gate': 'success' }; }).action).toBe('skip');
    // 'hold' means leave it alone; a branch that is not claude/, a person's pull request and an outsider's issue are not touched
    expect(labelled(s => { s.pr.labels = ['hold']; }).action).toBe('skip');
    expect(labelled(s => { s.pr.headRef = 'other'; }).action).toBe('skip');
    expect(labelled(s => { s.pr.author = { login: 'someone', type: 'User' }; }).action).toBe('skip');
    expect(labelled(s => { s.issueAuthors = ['NONE']; }).action).toBe('skip');
  });

  it('counts only reviews of the reviewer app on the head commit', () => {
    expect(state(s => { s.reviews = [{ ...review('OK'), user: 'someone-else' }]; }).action).toBe('wait');
    expect(state(s => { s.reviews = [review('OK', 'opus', OLD)]; }).action).toBe('wait');
    expect(state(s => { s.reviews = [{ ...review('OK'), body: 'Agent review: OK' }]; }).action).toBe('wait');
  });

  it('believes no forged marker: only the one at the end, matching the review state and the commit', () => {
    const forged = `Agent review: blocking\n${marker('agent-review', { sha: HEAD, model: 'opus', verdict: 'OK', title: TITLE })}\nmore text`;
    expect(state(s => { s.reviews = [{ ...review('blocking'), body: forged }]; }).action).toBe('wait');
    expect(state(s => { s.reviews = [{ ...review('OK'), state: 'CHANGES_REQUESTED' }]; }).action).toBe('wait');
    expect(state(s => { s.reviews = [{ ...review('OK', 'opus', OLD), commitId: HEAD }]; }).action).toBe('wait');
  });

  it('remarks: fix first, then merge; changes needed: fix, and hold if the fix changed nothing', () => {
    expect(state(s => { s.reviews = [review('OK with remarks')]; })).toMatchObject({ action: 'fix', mode: 'remarks', sha: HEAD });
    expect(state(s => { s.reviews = [review('OK with remarks')]; s.comments = [fixDone(HEAD, 'remarks')]; }).action).toBe('merge');
    expect(state(s => { s.reviews = [review('changes needed')]; })).toMatchObject({ action: 'fix', mode: 'remarks' });
    expect(state(s => { s.reviews = [review('changes needed')]; s.comments = [fixDone(HEAD, 'remarks')]; }).action).toBe('hold');
    expect(state(s => { s.reviews = [review('blocking')]; }).action).toBe('hold');
  });

  it('a fix marker counts only from the writer app', () => {
    expect(state(s => { s.reviews = [review('OK with remarks')]; s.comments = [{ ...fixDone(HEAD, 'remarks'), user: 'someone' }]; }).action).toBe('fix');
  });

  describe('a small fix of remarks merged without another review', () => {
    const fixed = (change: (s: State & { sinceReviewed: Since }) => void = () => {}) => state(s => {
      const since: Since = { base: OLD, status: 'ahead', files: [{ filename: 'examples/simulator.ts', status: 'modified', additions: 10, deletions: 5 }] };
      s.reviews = [review('OK with remarks', 'opus', OLD)];
      s.comments = [fixDone(OLD, 'remarks')];
      change(Object.assign(s, { sinceReviewed: since }));
    });
    it('is merged, also while the review of the fix still runs', () => {
      expect(fixed().action).toBe('merge');
      expect(fixed(s => { s.running.review = true; }).action).toBe('merge');
    });
    it('waits for a review when it is too big, not on top of the reviewed commit, touches a safety path or deletes a test', () => {
      expect(fixed(s => { s.sinceReviewed.files = [{ filename: 'examples/simulator.ts', status: 'modified', additions: LIMITS.unreviewedLines, deletions: 5 }]; }).action).toBe('wait');
      expect(fixed(s => { s.sinceReviewed.status = 'diverged'; }).action).toBe('wait');
      expect(fixed(s => { s.sinceReviewed.files.push({ filename: 'src/device/treadmill.ts', status: 'modified', additions: 1 }); }).action).toBe('wait');
      expect(fixed(s => { s.sinceReviewed.files.push({ filename: 'tests/a.test.ts', status: 'removed', deletions: 1 }); }).action).toBe('wait');
      expect(fixed(s => { s.comments = []; }).action).toBe('wait');
      expect(fixed(s => { s.reviews = [review('changes needed', 'opus', OLD)]; }).action).toBe('wait');
    });
    it('never for a safety change', () => {
      expect(fixed(s => { s.files = safetyFiles; s.sinceReviewed.files = [{ filename: 'examples/x.ts', additions: 1 }]; }).action).toBe('wait');
    });
  });

  it('a safety change needs an OK, is merged only on top of main', () => {
    const safe = (change: NonNullable<Parameters<typeof state>[0]>) => state(s => { s.files = safetyFiles; s.pr.labels = ['needs-hardware']; change(s); });
    expect(safe(s => { s.reviews = []; }).action).toBe('wait');
    expect(safe(s => { s.reviews = [review('OK', 'opus'), review('OK', 'sonnet')]; }).action).toBe('merge');
    expect(safe(s => { s.reviews = [review('OK', 'opus'), review('OK with remarks', 'sonnet')]; }).action).toBe('fix');
    expect(safe(s => { s.reviews = [review('OK', 'opus'), review('OK', 'sonnet')]; s.behindBy = 2; }).action).toBe('update');
    // Remarks the fix agent declined: the maintainer decides, a safety change is merged only on an OK
    expect(safe(s => { s.reviews = [review('OK', 'opus'), review('OK with remarks', 'sonnet')]; s.comments = [fixDone(HEAD, 'remarks')]; }).action).toBe('hold');
    expect(safe(s => { s.reviews = [review('OK', 'opus', HEAD, 'other title'), review('OK', 'sonnet')]; }).action).toBe('hold');
    // Right after main moved GitHub says UNKNOWN: the conflict that is solved first may be there, so no hold on the reviews yet
    const declined = (change: (s: State) => void) => safe(s => {
      s.reviews = [review('OK', 'opus'), review('OK with remarks', 'sonnet')]; s.comments = [fixDone(HEAD, 'remarks')]; change(s);
    });
    expect(declined(s => { s.mergeable = 'UNKNOWN'; }).action).toBe('wait');
    expect(declined(s => { s.mergeable = 'CONFLICTING'; })).toMatchObject({ action: 'fix', mode: 'conflict' });
    expect(declined(s => { s.mergeable = 'UNKNOWN'; s.headAgeHours = LIMITS.staleHours + 1; }).action).toBe('hold');
  });

  it('only the rules themselves go to the maintainer, every other hold is stuck', () => {
    const rules = state(s => { s.files = [{ filename: 'CLAUDE.md' }]; });
    expect([rules.action, holdLabel(rules)]).toEqual(['hold', 'needs-maintainer']);
    const stuck = [
      state(s => { s.reviews = [review('blocking', 'sonnet')]; }),
      state(s => { s.reviews = []; s.headAgeHours = LIMITS.staleHours + 1; }),
      state(s => { s.failedFixes = 2; }),
    ];
    for (const d of stuck) expect([d.action, holdLabel(d)]).toEqual(['hold', 'stuck']);
  });

  it('a handed-back pull request starts again: only the fix runs since the label came off count', () => {
    const run = (conclusion: string, created_at: string) => ({ status: 'completed', conclusion, created_at });
    const runs = [run('failure', '2026-11-20T10:00:00Z'), run('failure', '2026-11-20T11:00:00Z'), run('success', '2026-11-21T09:00:00Z'), run('failure', '2026-11-22T09:00:00Z')];
    expect(failedFixRuns(runs, null)).toBe(3);
    expect(failedFixRuns(runs, '2026-11-21T00:00:00Z')).toBe(1);
    expect(failedFixRuns([{ status: 'in_progress', conclusion: null, created_at: '2026-11-22T10:00:00Z' }], null)).toBe(0);
  });

  it('leaves a pull request that is stuck or for the maintainer alone', () => {
    expect(state(s => { s.pr.labels = ['stuck']; })).toMatchObject({ action: 'skip', reason: 'labelled stuck: the PM looks' });
    expect(state(s => { s.pr.labels = ['needs-maintainer']; }).action).toBe('skip');
  });

  it('does not set needs-hardware by itself', () => {
    expect(state(s => { s.files = safetyFiles; }).addLabels).toEqual([]);
    expect(state().addLabels).toEqual([]);
  });

  it('stops after the limit of reviews', () => {
    const many = Array.from({ length: LIMITS.reviews }, (_, i) => review('changes needed', 'opus', i === LIMITS.reviews - 1 ? HEAD : `${i}`.repeat(40)));
    expect(state(s => { s.reviews = many; }).action).toBe('hold');
    expect(state(s => { s.reviews = many; s.holdResetAt = '2026-11-17T00:00:00Z'; }).action).toBe('fix');
  });

  it('checks: waits for them, fixes a failing one once, never merges without them', () => {
    expect(state(s => { s.checks = { test: 'success' }; }).action).toBe('wait');
    expect(state(s => { s.checks = { test: 'success', 'safety-gate': 'skipped' }; }).action).toBe('wait');
    expect(state(s => { s.checks.test = 'failure'; })).toMatchObject({ action: 'fix', mode: 'checks' });
    expect(state(s => { s.checks.test = 'failure'; s.comments = [fixDone(HEAD, 'checks')]; }).action).toBe('hold');
    expect(state(s => { s.checks = {}; s.headAgeHours = LIMITS.staleHours + 1; }).action).toBe('hold');
  });

  it('a conflict: one try by the fix agent, then the maintainer', () => {
    expect(state(s => { s.mergeable = 'CONFLICTING'; })).toMatchObject({ action: 'fix', mode: 'conflict' });
    expect(state(s => { s.mergeable = 'CONFLICTING'; s.comments = [fixDone(HEAD, 'conflict')]; }).action).toBe('hold');
    expect(state(s => { s.mergeable = 'UNKNOWN'; }).action).toBe('wait');
  });

  it('the title: a Conventional Commit without "!", the one that was reviewed', () => {
    expect(state(s => { s.pr.title = 'Fix the name'; }).action).toBe('hold');
    expect(state(s => { s.pr.title = 'feat!: everything new'; }).action).toBe('hold');
    expect(state(s => { s.pr.title = 'chore: nothing to see'; }).action).toBe('hold');
  });

  it('at most a few agent merges a day', () => {
    expect(state(s => { s.mergedToday = LIMITS.mergesPerDay; }).action).toBe('wait');
  });
});

describe('agent pipeline: the clock of a head commit', () => {
  const hours = (h: number) => new Date(Date.UTC(2026, 10, 23, 12) - h * 3.6e6).toISOString();
  const NOW = Date.UTC(2026, 10, 23, 12);

  it('runs from the first workflow run of the head, or its commit when nothing ran', () => {
    expect(headAge(NOW, [hours(10), hours(8)], hours(30), null)).toBeCloseTo(10);
    expect(headAge(NOW, [], hours(30), null)).toBeCloseTo(30);
  });

  it('starts again when `stuck` or `needs-maintainer` is taken off: the agents get a new window', () => {
    expect(headAge(NOW, [hours(10)], hours(30), hours(1))).toBeCloseTo(1);
    expect(headAge(NOW, [], hours(30), hours(2))).toBeCloseTo(2);
    // A label taken off before the head was pushed changes nothing
    expect(headAge(NOW, [hours(3)], hours(30), hours(9))).toBeCloseTo(3);
  });
});

describe('release gate', () => {
  const who = ['caenderl'];
  const ok = { user: 'caenderl', body: '/hardware-ok', createdAt: '2026-11-20T00:00:00Z' };
  const pr = (files: string[], comments: (typeof ok)[] = [], labels: string[] = []) =>
    ({ number: '1', title: 't', files: files.map(filename => ({ filename })), labels, comments, mergedAt: '2026-11-18T00:00:00Z' });

  it('reads the owners from CODEOWNERS', () => {
    expect(owners('# x\n*   @caenderl @other\nsrc/ @x')).toEqual(['caenderl', 'other']);
  });

  it('holds a release with a safety change nobody checked on a treadmill', () => {
    expect(releaseGate([pr(['src/safety/a.ts'])], [], who)).toHaveLength(1);
    expect(releaseGate([pr(['examples/a.ts'], [], ['needs-hardware'])], [], who)).toHaveLength(1);
    expect(releaseGate([pr(['examples/a.ts'])], [], who)).toHaveLength(0);
  });

  it('lets it pass after the owner confirmed after the merge, on the pull request or once on the release pull request', () => {
    expect(releaseGate([pr(['src/safety/a.ts'], [ok])], [], who)).toHaveLength(0);
    expect(releaseGate([pr(['src/safety/a.ts'])], [ok], who)).toHaveLength(0);
  });

  it('only the owner, only the bare command, only after the merge', () => {
    expect(confirms({ ...ok, user: 'someone' }, who, '')).toBe(false);
    expect(confirms({ ...ok, body: 'looks fine, /hardware-ok later' }, who, '')).toBe(false);
    expect(confirms({ ...ok, body: 'Done.\n/hardware-ok\n' }, who, '')).toBe(true);
    expect(releaseGate([pr(['src/safety/a.ts'], [{ ...ok, createdAt: '2026-11-17T00:00:00Z' }])], [], who)).toHaveLength(1);
  });
});

describe('reviewed locally: no review on GitHub', () => {
  const person = { author: { type: 'User' } };
  const commit = (message: string, more = {}) => ({ commit: { message, verification: { verified: false } }, parents: [{ sha: 'a' }], ...more });
  const reviewed = commit('fix: x\n\nLocal-Review: done\n');
  const merge = (over = {}) => ({
    commit: { message: "Merge branch 'main' into x", verification: { verified: true } },
    committer: { login: 'web-flow' }, parents: [{ sha: 'a' }, { sha: 'b' }], ofMain: true, ...over,
  });

  it('reads the line of the head commit, on a person\'s pull request only', () => {
    expect(reviewedLocally(person, reviewed)).toBe(true);
    expect(reviewedLocally(person, commit('fix: x'))).toBe(false);
    expect(reviewedLocally(person, commit('docs: how Local-Review: done works'))).toBe(false);
    expect(reviewedLocally({ author: { type: 'Bot' } }, reviewed)).toBe(false);
  });

  it('keeps it over a merge of main that GitHub made, over no other merge', () => {
    expect(reviewedLocally(person, merge(), reviewed)).toBe(true);
    expect(reviewedLocally(person, merge(), commit('fix: x'))).toBe(false);
    expect(reviewedLocally(person, merge({ committer: { login: 'someone' } }), reviewed)).toBe(false);
  });

  it('keeps it over several merges of main in a row, and stops at the first commit that is not one', () => {
    expect(reviewedLocally(person, merge(), merge(), reviewed)).toBe(true);
    expect(reviewedLocally(person, merge(), merge(), commit('fix: x'))).toBe(false);
    expect(reviewedLocally(person, merge(), commit('fix: x'), reviewed)).toBe(false);
    expect(reviewedLocally(person, merge(), merge({ committer: { login: 'someone' } }), reviewed)).toBe(false);
    expect(reviewedLocally(person, merge(), merge())).toBe(false);
    // A merge GitHub made, but of another branch than main: nobody reviewed that
    expect(reviewedLocally(person, merge({ ofMain: false }), reviewed)).toBe(false);
    expect(reviewedLocally(person, merge(), merge({ ofMain: undefined }), reviewed)).toBe(false);
  });

  it('counts as OK; a review of the commit on GitHub counts before it', () => {
    expect(state(s => { s.reviews = []; }).action).toBe('wait');
    expect(state(s => { s.reviews = []; s.localReview = true; }).action).toBe('merge');
    expect(state(s => { s.localReview = true; s.reviews = [review('blocking')]; }).action).toBe('hold');
  });

  it('one OK merges belt code, from GitHub or from the local review', () => {
    const belt = (change: (s: State) => void) => state(s => { s.files = safetyFiles; s.pr.labels = ['needs-hardware']; change(s); });
    expect(belt(s => { s.reviews = [review('OK', 'sonnet')]; }).action).toBe('merge');
    expect(belt(s => { s.reviews = []; s.localReview = true; }).action).toBe('merge');
  });
});

describe('a session before it merges: what waits for the maintainer', () => {
  const file = { filename: 'src/ui/routes/list.ts' };
  it('lets an ordinary change through', () => {
    expect(sessionMerge([file], [])).toEqual({ safety: false, waits: [] });
  });
  it('stops at the rules themselves, a removed test and the labels of the maintainer', () => {
    expect(sessionMerge([{ filename: '.github/workflows/ci.yml' }], []).waits).toEqual(['.github/workflows/ci.yml']);
    expect(sessionMerge([{ filename: 'tests/x.test.ts', status: 'removed' }], []).waits).toEqual(['removed test tests/x.test.ts']);
    expect(sessionMerge([file], ['hold', 'needs-hardware', 'needs-maintainer']).waits).toEqual(['label hold', 'label needs-maintainer']);
  });
});

describe('agent pipeline: dependency updates of Dependabot', () => {
  const NPM = 'https://registry.npmjs.org/';
  const entry = (name: string, version: string, more = {}) => ({ version, resolved: `${NPM}${name}/-/${name.split('/').pop()}-${version}.tgz`, integrity: 'sha512-x', dev: true, ...more });
  interface Deps { devDependencies: Record<string, string>; scripts?: Record<string, string>; version?: string }
  const side = (dev: Record<string, string>, extra: Record<string, unknown> = {}, pkg: Partial<Deps> = {}) => ({
    pkg: { name: 'x', version: '1.0.0', devDependencies: dev, ...pkg },
    lock: { lockfileVersion: 3, packages: { '': { name: 'x', version: '1.0.0', devDependencies: dev },
      ...Object.fromEntries(Object.entries(dev).map(([n, v]) => [`node_modules/${n}`, entry(n, v)])), ...extra } },
  });
  const both = [{ filename: 'package.json', status: 'modified' }, { filename: 'package-lock.json', status: 'modified' }];
  const lockOnly = [both[1]];
  const from = side({ vite: '8.4.1', knip: '6.1.0', esbuild: '0.28.2', 'ftms-treadmill': '0.5.0' });
  const to = (change: Record<string, string>, extra = {}, pkg = {}) => bumpProblem(both, from, side({ ...from.pkg.devDependencies, ...change }, extra, pkg));

  it('takes version lines only: minor and patch, with their packages from npm', () => {
    expect(to({ vite: '8.5.0', knip: '6.1.1', esbuild: '0.28.3' })).toBeNull();
    // The same package once more, in another place
    expect(to({ vite: '8.5.0' }, { 'node_modules/vite/node_modules/knip': entry('knip', '6.1.0') })).toBeNull();
  });

  it('leaves a major version, 0.x included, and a prerelease to the PM', () => {
    expect(to({ vite: '9.0.0' })).toMatch(/vite/);
    expect(to({ esbuild: '0.29.0' })).toMatch(/esbuild/);
    expect(to({ vite: '8.5.0-beta.1' })).toMatch(/vite/);
  });

  it('leaves anything else in package.json to the PM: a new dependency, a script, another block', () => {
    expect(to({ extra: '1.0.0' })).toMatch(/package\.json/);
    expect(to({ vite: '8.5.0' }, {}, { scripts: { postinstall: 'x' } })).toMatch(/package\.json/);
    expect(to({ vite: '8.5.0' }, {}, { version: '1.0.1' })).toMatch(/package\.json/);
    const { 'ftms-treadmill': _gone, ...less } = from.pkg.devDependencies;
    expect(bumpProblem(both, from, side({ ...less }))).toMatch(/package\.json/);
  });

  it('reads the lock file: another source, a new install script, a new package', () => {
    const bad = (more: object) => to({ vite: '8.5.0' }, { 'node_modules/vite': entry('vite', '8.5.0', more) });
    expect(bad({ resolved: 'https://example.org/vite.tgz' })).toMatch(/vite/);
    expect(bad({ resolved: `${NPM}other/-/other-8.5.0.tgz` })).toMatch(/vite/);
    expect(bad({ integrity: undefined })).toMatch(/vite/);
    expect(bad({ hasInstallScript: true })).toMatch(/install script/);
    expect(bad({ dev: undefined })).toMatch(/runtime/);
    // Also as a dev package: the app bundles some of them, so a new one can be code that ships
    for (const more of [{}, { dev: undefined }, { dev: undefined, optional: true }])
      expect(to({ vite: '8.5.0' }, { 'node_modules/tiny': entry('tiny', '1.0.0', more) })).toMatch(/tiny is a new package/);
    expect(bad({ dev: undefined, optional: true })).toMatch(/runtime/);
    expect(bad({ resolved: `${NPM}vite/-/../../evil/-/evil-1.0.0.tgz` })).toMatch(/vite/);
    expect(bad({ resolved: `${NPM}vite/-/vite-8.4.9.tgz` })).toMatch(/vite/);
    const crafted = '8.5.0.tgz/../../../evil/-/evil-1.0.0';
    expect(bad({ version: crafted, resolved: `${NPM}vite/-/vite-${crafted}.tgz` })).toMatch(/vite/);
    // package.json says one version, the lock file another
    expect(to({ vite: '8.5.0' }, { '': { name: 'x', version: '1.0.0', devDependencies: { vite: '8.4.1' } } })).toMatch(/lock file/);
  });

  it('takes a new package only as one more platform of a package that is there', () => {
    const optional = { optional: true, os: ['linux'], cpu: ['x64'] };
    const parent = (version: string, wants: object) => ({ 'node_modules/vite': entry('vite', version, { optionalDependencies: wants }) });
    const old = side(from.pkg.devDependencies, { ...parent('8.4.1', { '@vite/linux-x64': '8.4.1' }), 'node_modules/@vite/linux-x64': entry('@vite/linux-x64', '8.4.1', optional),
      'node_modules/@plain/a': entry('@plain/a', '1.0.0') });
    const add = (name: string, more: object = {}, wants: object = { [name]: '8.5.0' }) => bumpProblem(both, old, side({ ...from.pkg.devDependencies, vite: '8.5.0' }, {
      ...parent('8.5.0', wants), [`node_modules/${name}`]: entry(name, '8.5.0', { optional: true, os: ['android'], cpu: ['arm64'], ...more }) }));
    const android = '@vite/android-arm64';
    expect(add(android)).toBeNull();
    expect(add(android, { os: undefined, cpu: ['wasm32'] })).toBeNull();
    // Not optional, for every platform, nobody there asks for exactly this version
    for (const more of [{ optional: undefined }, { os: undefined, cpu: undefined }, { os: [], cpu: [] }, { os: ['!aix'], cpu: undefined }, { os: ['any'], cpu: undefined }]) expect(add(android, more)).toMatch(/new package/);
    for (const wants of [{}, { [android]: '^8.5.0' }, { [android]: '8.4.1' }]) expect(add(android, {}, wants)).toMatch(/new package/);
    // Another scope, a scope without platform packages, no scope
    for (const name of ['@other/android-arm64', '@plain/android-arm64', 'vite-android-arm64']) expect(add(name)).toMatch(/new package/);
    // The other checks hold for it too
    expect(add(android, { hasInstallScript: true })).toMatch(/install script/);
    expect(add(android, { dev: undefined })).toMatch(/runtime/);
    expect(add(android, { resolved: 'https://example.org/x.tgz' })).toMatch(/somewhere else/);
    // Only a package that was there before can bring one, not another new one
    expect(bumpProblem(both, old, side({ ...from.pkg.devDependencies, vite: '8.5.0' }, { ...parent('8.5.0', { '@vite/evil': '8.5.0' }),
      'node_modules/@vite/evil': entry('@vite/evil', '8.5.0', { optional: true, os: ['android'], optionalDependencies: { [android]: '8.5.0' } }),
      [`node_modules/${android}`]: entry(android, '8.5.0', { optional: true, os: ['android'] }) }))).toMatch(/android-arm64 is a new package/);
    // Nor the lock file's own entry, which nothing compares with package.json
    const dev = { ...from.pkg.devDependencies, vite: '8.5.0' };
    expect(add(android, {}, {})).toMatch(/new package/);
    expect(bumpProblem(both, old, side(dev, { '': { name: 'x', version: '1.0.0', devDependencies: dev, optionalDependencies: { [android]: '8.5.0' } },
      [`node_modules/${android}`]: entry(android, '8.5.0', { optional: true, os: ['android'] }) }))).toMatch(/new package/);
  });

  it('a lock file alone: minor and patch of packages that are there', () => {
    const lock = (extra: object) => bumpProblem(lockOnly, side({ vite: '8.4.1' }, { 'node_modules/cross-spawn': entry('cross-spawn', '7.0.6') }), side({ vite: '8.4.1' }, { ...extra }));
    expect(lock({ 'node_modules/cross-spawn': entry('cross-spawn', '7.1.2') })).toBeNull();
    expect(lock({ 'node_modules/cross-spawn': entry('cross-spawn', '8.0.0') })).toMatch(/cross-spawn/);
  });

  it('leaves every other file to the PM', () => {
    const after = side({ ...from.pkg.devDependencies, vite: '8.5.0' });
    expect(bumpProblem([...both, { filename: 'src/x.ts', status: 'modified' }], from, after)).toMatch(/src\/x\.ts/);
    expect(bumpProblem([{ filename: '.github/workflows/ci.yml', status: 'modified' }], from, after)).toMatch(/ci\.yml/);
    expect(bumpProblem([], from, after)).toMatch(/no lock file/);
  });

  const TITLE_BUMP = 'build: Bump vite from 8.4.1 to 8.5.0';
  const dependabot = (change: (s: State) => void = () => {}) => state(s => {
    s.pr.headRef = 'dependabot/npm_and_yarn/vite-8.5.0'; s.pr.title = TITLE_BUMP;
    s.pr.author = { login: 'dependabot[bot]', type: 'Bot' }; s.pr.authorAssociation = 'NONE';
    s.files = both; s.reviews = []; s.bumpProblem = null; change(s);
  });
  const ok = review('OK', 'sonnet', HEAD, TITLE_BUMP);

  it('starts the review with a commit of the app once the checks are green, then merges on OK', () => {
    expect(dependabot().action).toBe('kick');
    expect(dependabot(s => { s.headKicked = true; }).action).toBe('wait');
    expect(dependabot(s => { s.headKicked = true; s.reviews = [ok]; }).action).toBe('merge');
  });

  it('waits for the checks before it spends a review, and after the commit again', () => {
    expect(dependabot(s => { s.checks = {}; }).action).toBe('wait');
    expect(dependabot(s => { s.headKicked = true; s.reviews = [ok]; s.checks = { [REQUIRED_CHECKS[0]]: 'pending' }; }).action).toBe('wait');
  });

  it('starts no fix: failing checks, remarks and a conflict go to the PM', () => {
    expect(dependabot(s => { s.checks[REQUIRED_CHECKS[0]] = 'failure'; }).action).toBe('hold');
    for (const v of ['OK with remarks', 'changes needed', 'blocking'] as const)
      expect(dependabot(s => { s.headKicked = true; s.reviews = [review(v, 'sonnet', HEAD, TITLE_BUMP)]; }).action).toBe('hold');
    expect(dependabot(s => { s.mergeable = 'CONFLICTING'; }).action).toBe('wait');
    expect(dependabot(s => { s.headKicked = true; s.mergeable = 'CONFLICTING'; }).action).toBe('hold');
    expect(dependabot(s => { s.headKicked = true; s.reviewFailed = true; }).action).toBe('hold');
  });

  it('skips what is not a plain update, is labelled, or only looks like Dependabot', () => {
    expect(dependabot(s => { s.bumpProblem = 'vite 8.4.1 → 9.0.0'; }).action).toBe('skip');
    expect(dependabot(s => { s.bumpProblem = undefined; }).action).toBe('skip');
    for (const l of ['hold', 'stuck', 'needs-maintainer']) expect(dependabot(s => { s.pr.labels = [l]; }).action).toBe('skip');
    expect(dependabot(s => { s.pr.author = { login: 'someone', type: 'User' }; }).action).toBe('skip');
    expect(dependabot(s => { s.humanChangesRequested = true; }).action).toBe('skip');
  });
});
