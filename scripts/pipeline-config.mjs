// What of the agent pipeline differs in this repository; agent-pipeline.mjs itself is the same file in walkflow, ftms-treadmill
// and route-store. The belt-code lists are in paths.mjs.

export const HOME = 'walkflow-app/ftms-treadmill';

/** What `main` needs green */
export const REQUIRED_CHECKS = ['test', 'safety-gate'];

/** A fix of remarks up to this many lines is merged without another review (0: never) */
export const UNREVIEWED_LINES = 30;

/** Never merged by an agent: the rules (CLAUDE.md, .claude/, .github/, scripts/), the build and test configuration, and dependencies
 *  (but for plain updates of Dependabot, bumpProblem in agent-pipeline.mjs): the stop list of meta process/PRINCIPLES.md. A deny list */
export const PROTECTED = [
  /^\.github\//, /^\.claude\//, /(^|\/)CLAUDE\.md$/, /^scripts\//, /^tests\/architecture\.test\.ts$/,
  /^package(-lock)?\.json$/, /^\.npmrc$/, /^\.nvmrc$/, /^\.node-version$/, /^\.husky\//,
  /^\.oxlintrc\.json$/, /^knip\.json$/, /^tsconfig[^/]*\.json$/, /^vitest\.config/,
  /^release-please-config\.json$/, /^\.release-please-manifest\.json$/,
  // The promises of the library: a change is a `safety` commit and a minor version, merged by the maintainer (no test is demanded for a wording)
  /^docs\/LIBRARY\.md$/,
];

/** The checklist of the treadmill checks is in walkflow
 *  @type {string | null} */
export const CHECKLIST = null;

/** Only the app depends on the library that drives the belt
 *  @type {string | null} */
export const LIBRARY = null;
