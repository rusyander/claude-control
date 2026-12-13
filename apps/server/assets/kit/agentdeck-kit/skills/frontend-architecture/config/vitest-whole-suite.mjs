/**
 * "Is this a run of the whole suite?" from vitest's argv — one answer for every vitest.config.ts of
 * the workspace. Coverage and its thresholds belong to the whole suite only: a part of the suite fails
 * a threshold by definition, and two concurrent coverage runs share the report directory.
 *
 * argv is parsed by vitest ITSELF (`parseCLI`, its own command-line parser), not by a hand-kept flag
 * list: a hand-written parser fell behind the version — a flag value after a space (`--reporter json`)
 * was taken for a file filter and silently switched coverage off, and new narrowing flags
 * (`--last-failed`) switched it on for a partial run, which then went red on the threshold.
 *
 * The caller passes `parseCLI` from its own `vitest/node`: the version must be the one that runs the
 * package's tests, and a workspace root may have no vitest to import.
 *
 * Partial run: a file filter, `-t`/`--testNamePattern`, `--changed`, `related`/`--related`,
 * `--since-last-run`, `--last-failed`. argv `parseCLI` throws on is not the whole suite either. An
 * unknown flag does parse (true here); vitest itself then refuses the run, so coverage never starts.
 */
const NARROWING = ['changed', 'related', 'sinceLastRun', 'lastFailed'];

export function isWholeSuite(args, parseCLI) {
  let parsed;
  try {
    parsed = parseCLI(['vitest', ...args]);
  } catch {
    return false;
  }
  const { filter, options } = parsed;
  if (filter.length > 0) return false;
  if (options.testNamePattern !== undefined) return false;
  // `--changed` without a value is `true`, with one a git ref; `--no-…` is `false`, the suite is whole.
  return NARROWING.every((name) => options[name] === undefined || options[name] === false);
}

/**
 * The package's `experimental` block: dependency records (the modules each test file loaded) are
 * written by a whole-suite run only. `--since-last-run` (the flag turns recording on itself) then
 * starts from the last whole run instead of running the whole suite on its first call.
 *
 * A partial run records nothing on purpose: with records on, `--changed` takes the records instead of
 * the static graph and always runs a file that has none — before the first whole run `--changed` would
 * run almost the whole suite. Recording costs about 5 % of a whole run (measured 14.4 → 15.1 s).
 */
export function wholeSuiteExperimental(wholeSuite) {
  return { recordDependencies: wholeSuite };
}
