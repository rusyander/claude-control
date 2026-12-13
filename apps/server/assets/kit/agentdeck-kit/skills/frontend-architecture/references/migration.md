# Module: moving an existing project to TS 7 / oxlint / oxfmt / Vitest 5 / pnpm 12

**When:** an EXISTING project, and only on the human's explicit request. Greenfield takes the floor in
`tooling.md` directly. Every number below is measured on one real monorepo (~2400 test files, 16 CPUs,
Windows 11), 16–18.11.2026 — a reference, not a promise; re-measure on the project. Vendor numbers
are claims until the project's own after-timing exists.

## Proof rules — they make "nothing breaks" true

- Old-tool wall time first. ONE old run + ONE new run; repeat only near a decision threshold or as a
  correctness check (shuffle seeds), never as a benchmark series. Record machine load next to each number;
  never time two heavy jobs at once.
- Every result cache / replay layer OFF while timing and in red/green proofs: a replaying verify-ledger
  returned a green run in 1.3–5.4 s instead of the real one. A log carrying a replay marker, or a run the
  machine slept through, is void — redo it.
- Parity in BOTH directions: the same findings/statuses on the tree, AND a planted defect per rule / error
  class / test still goes red with the new tool. Restore plants byte-identical (sha).
- One switch per experiment, each behind a revert switch (env or config).
- Test-status compare script: key `<file> > <describe…> > <title>` → MULTISET of statuses + one `<file> > [file]`
  entry per file (catches collect/afterAll failures), diffed both ways; an unparsable, truncated or pending
  report is a failure. Self-test it on doctored reports until every corruption goes red.

## Order

Baseline on the OLD versions (the parity reference) → one tool per step → speed experiments on the new
versions → formatter LAST. Baseline here: tsc 5.9 58–62 s, ESLint 61–63 s, Prettier 74–81 s (99.6 s
at the swap), depcruise 23–25 s.

## TypeScript 7 (type-check)

- `typescript7: npm:typescript@7.0.2` for `tsc`; `typescript ^5.9.3` stays as the library (typescript-eslint,
  dependency-cruiser, Storybook, editors — TS 7 has no classic JS API). Package script
  `node ../../node_modules/typescript7/bin/tsc --noEmit`; root `pnpm -r --no-sort --workspace-concurrency=0 type-check`.
- TS 7 refuses `baseUrl` (TS5102): drop it, make `paths` relative (`./src/*`); depcruise keeps a separate
  `tsconfig.depcruise.json` with `baseUrl` (read through TS 5.9 only).
- Proof: 0 errors on the tree with both compilers; one planted error per class you rely on (strict null, implicit
  any, unused local, bad import, wrong generic, JSX prop, unchecked index, type import without `type`)
  reported by 7 at the same file:line as by 5.9. Ours: 220 = 220 plants, 0 on the clean tree.
- Gain: 58–62 → 10.5–12.9 s quiet; 124 → 27 s under 36–84 % load (~5×).
- Language server: hover/definition exact within a package; cross-package references incomplete — keep text search.

## oxlint (lint) — oxlint only, ESLint removed

- Map EVERY active rule: name, severity, options, glob, override. Categories all off, every rule named — an
  oxlint upgrade then switches nothing on silently. Ours: 95 rules, 0 lost, each red on a plant.
- Native vs JS plugin: rules-of-hooks, exhaustive-deps, `import/no-namespace`, `unicorn/filename-case`,
  max-lines, no-nested-ternary, no-lonely-if, max-depth, max-nested-callbacks, complexity are native.
  Not native: `no-restricted-syntax`, `import/no-internal-modules`, boundaries. eslint-plugin-check-file
  runs as a JS plugin (folder naming red on a plant, 18.11).
- Where the oxlint twin catches something else, run the ESLint implementation through a JS plugin
  (`config/oxlint-plugins.mjs`): `no-restricted-syntax`, `no-undef` (ignores `/* global */`),
  `no-useless-assignment` (false positives), `no-unsafe-optional-chaining` (sees through `as`), `no-dupe-args`
  and `no-octal` (absent), ts `no-unused-vars` (misses unused `declare class/function/module`). `eslint` +
  `typescript-eslint` stay installed as rule libraries.
- JS-plugin rules are single-threaded: ~35 s vs 0.5 s native on ~10k files. Shard the full run across
  processes (4 shards; 6 were not faster), one config for all shards.
- Disable directives are renamed to oxlint's names: `eslint-disable-next-line eslint-js/no-unused-vars`.
- `.cjs` is parsed as CommonJS (ESLint treated it as a module): `module`/`require` declared, `no-redeclare`
  sees builtin globals. A glob without `./` matches at any depth; `./*.mjs` = root only.
- An override that sets a rule of a non-default plugin must list that plugin in its own `plugins` — without
  it the rule is silently inert (proved 18.11: `unicorn/filename-case` fired only after that).
- `no-restricted-syntax` options are replaced per override, never merged: repeat the full selector list.
- lint-staged: `oxlint --no-error-on-unmatched-pattern`. A QA check that every override's glob matches files.
- Boundaries, barrel, cycles → dependency-cruiser (needs a resolver), not the linter.
- Removed with ESLint: `@eslint/js`, `eslint-plugin-import`, `eslint-plugin-react-hooks`, `globals`, the
  flat config. Editor: Oxc extension (`oxc.oxc-vscode`) reads `.oxlintrc.json`.
- Proof: identical findings both directions incl. warnings (ours: the same 569) + a plant per rule.
- Gain: 678 → 25 s under load, ≈62 s quiet before (~3×); pre-commit on 10 files 6.8 → 2.9 s.

## Formatter — Prettier → oxfmt (done 18.11)

LAST, after lint. Biome rejected: ~390 changed files against oxfmt's 141, and its lint is redundant next to
oxlint. Prettier is removed only when oxfmt checks every file type Prettier checked (here: all); a type oxfmt
cannot do stays with Prettier for that type only, named.

1. `oxfmt` pinned exact (pre-1.0; ours 0.79.0). `oxfmt --migrate=prettier` drafts `.oxfmtrc.jsonc` from
   `.prettierrc.json`; the `.prettierignore` lines move to `ignorePatterns`, each reason as a comment above it.
   Reference: `config/oxfmtrc.jsonc.txt`.
2. `sortPackageJson` defaults to `true` — set `false`, or every `package.json` gets reordered.
3. Unknown or misspelt keys are accepted silently, so a typo is inert. Mutant check: flip each setting and
   drop each ignore one at a time; each must change the set `--list-different` reports (ours 15/15 red).
4. lint-staged: `oxfmt --check --no-error-on-unmatched-pattern`, globs widened to every type it formats.
5. oxfmt skips lock files on its own (`package-lock.json` stays npm's) and reads `.gitignore` +
   `.git/info/exclude`: a locally excluded folder is out of the local check — CI sees the clean tree.
6. Reformat = one formatting-only commit, its hash in `.git-blame-ignore-revs`. Ours: 128 files — union /
   intersection line breaks, Markdown list continuation indent, a few wraps. A file a human edits in
   parallel stays out of it and stays red until its owner formats it. A Markdown file a tool reads line by
   line (a task ledger: one item per line, sub-items under the item text, not at a list indent) goes to
   `ignorePatterns` instead: oxfmt reads those sub-items as paragraph continuation and joins them into the
   parent line — same HTML, so the equivalence check stays green, but the line structure is gone.
7. Proof per changed file, by an equivalence checker that is self-tested first (equal pair green, semantic
   pair red, per comparator): TS/JS same compiler AST (positions and trivia ignored, parens unwrapped,
   comment texts as a multiset), JSON/YAML same value, Markdown same HTML; any other extension = red. Run on
   the working tree AND commit to commit; a planted `===`→`!==` goes red. Then type-check, lint, builds;
   a planted unformatted file goes red in `format:check` and pre-commit.
8. Content fingerprint ledgers (twin pairs, help sources) re-recorded ONLY for files the reformat touched,
   and only where the pre-reformat fingerprint equalled the record — an entry already stale stays red.
9. Scripts `"format": "oxfmt"`, `"format:check": "oxfmt --check"`; docs and CI call the script.
10. Gain: Prettier 99.6 s → oxfmt 2.1 s on the whole tree (−98 %), one run each.

## Vitest 4 → 5.1, Vite 8.1 → 8.3.8

- Engines `^22.12 || ^24 || >=26` (23/25 unsupported); peer Vite `^6.4 || ^7 || ^8`.
- Parity pins for the first upgraded run: `clearMocks: false` (5.x default true), `fsModuleCache: false`
  (5.1 sets `??= true`, so a plain upgrade is already a cache experiment), `reporters: ['default']` (new
  default `minimal` hides per-file lines). `.vitest/` → gitignore + lint ignore.
- Unawaited `resolves`/`rejects`/`toMatchFileSnapshot` now FAIL: scan with an AST checker self-tested on
  planted bad and good forms (ours: 0 of 408).
- `.each` titles changed (344 renames here) — map them in the compare keys, not as status diffs.
- `--last-failed` with nothing failed exits 1 → `--passWithNoTests`.
- Build the bundle and Storybook on the new Vite: build 25 → 20 s, Storybook 34 → 24 s, no new warning.
- `import viteConfig from './vite.config'` prints Vite 8.3's configLoader notice → import `./vite.config.ts`
  with `allowImportingTsExtensions`.
- Rolldown 1.2 moved lazy code into the entry (228 → 389 kB gzip): `build.rolldownOptions.experimental.
  chunkOptimization.avoidRedundantChunkLoads: false` → 227.8 kB. Re-measure on every Vite upgrade.
- Result: web 100 → 36 s; core ×1.00 (2273 vs 2365 s, reversed-order pair — the first +27 % was order bias).

## Whole-suite detector and mid-work runs

- Coverage + thresholds on a whole-suite run only, decided by vitest's own `parseCLI`
  (`config/vitest-whole-suite.mjs`). A hand-written detector dropped coverage on `--reporter json` and
  switched it on for `--since-last-run`/`--last-failed`/`--changed`, failing partial runs on thresholds.
- `experimental.recordDependencies` on whole-suite runs only: with records on, `--changed` runs every
  unrecorded file (≈ whole suite before the first full run). Selection 2.3 s vs 7.5 s static; `--since-last-run`
  with no edit 3 s / 0 files; recording costs ~5 % (14.4 → 15.1 s). Static `--changed` can be too wide (core:
  274 of 894 files). Records live in the checkout's `node_modules` — per worktree.

## Adopted speed experiments (each with its proof)

- **isolate:false per package** (web 50.3 → 32.7 s, −35 %): files that replace modules (`vi.mock`/`doMock`/
  `resetModules`) stay in an isolated project; a boundary setup file restores globals, env, timers, mocks and
  global singletons (defensive only — removing it stayed green); heap cap 1 GB per worker (peak 197 MB).
  Proof: 0 status diffs, 3 shuffle seeds, coverage ±0.1 pp, product mutants red in both projects.
- **fsModuleCache** (web −24…26 %): key = module content, config files, plugin names, lockfile, coverage
  provider — NOT `define`/plugin options (→ `vitest --clearCache`); never prunes. Proof: staleness mutants
  (direct, transitive, isolated, coverage) red with the cache warm. Rejected where transform is 1–2 %.
- **Template git repo** copied per test instead of init + commits: 50.4 → 30.8 s.
- **Workers:** a global `VITEST_MAX_WORKERS` overrides both config and `--maxWorkers`. Uncapped (15): web
  34.4 → 21.3 s, server 746.8 → 406.7 s; core −18 % but reds 5 → 32 (timeouts) → core pins `'50%'` locally.

## pnpm 12.21.0

- Pin exact in `packageManager`; global pnpm ≥10.34.5 / ≥11.10.0 to switch (older breaks). Fallback 10.34.9; skip 11.
- `pnpm-workspace.yaml`: `allowBuilds` for every dependency with a build script; `verifyDepsBeforeRun: false`
  when scripts assume an explicit install. CI: `pnpm/action-setup` v6.
- Proof: frozen install exit 0; lock diff = only a new first YAML document (167 insertions, dependency
  document identical); tree 853 = 853 reachable name@version; both must-fails red —
  `ERR_PNPM_IGNORED_BUILDS` (allowBuilds removed), `ERR_PNPM_FROZEN_LOCKFILE_WITH_OUTDATED_LOCKFILE` (old lock).
- Pin hand-off from an older global costs +0.4 s per call. The v12 speed gain itself is NOT measured.

## Parallel checkout for worktrees

- Install is ≈85 % of copy setup; on a 13.5k-file repo `git worktree add` 24.5 → 6.0 s (−18.8 s per copy) with
  `git -c checkout.workers=<n> worktree add`.
- Workers: 1 → 24.0 s, 4 → 6.6, 8 → 4.6, 32 → 4.6; three copies at once 21.6 vs 9.9 s → default 8, switch to 1
  by env. No effect below 100 files; LFS entries stay sequential.
- Proof: byte-identical tree incl. LFS, CRLF, UTF-16, symlinks, 342-char paths; `git status` clean.

## Rejected (with reasons)

- server isolate:false: failures 25 → 66 (real-process leaks). core isolate:false: import ~3 % of time.
- threads pool with a heap-cap `execArgv`: `ERR_WORKER_INVALID_EXEC_ARGV`.
- Splitting slow test files: the pool is saturated, wall = sum / workers. Fake timers: ~0.3 % of time.
- Node compile cache for short processes: no stable gain (hooks −16…+14 ms), identical output.
- swc/esbuild (Vite 8 is Rolldown/Oxc), Bun test / node:test (mock semantics, mass rewrite), Turborepo/Nx
  cache (stale-green risk), git fsmonitor (status already 0.1 s), coverage provider switch (already v8).
- pnpm `--offline` (a store miss becomes a failure, gain ≈0), global virtual store (links leave the copy,
  Vite/realpath friction), `core.untrackedCache` (noise), sparse checkout (checks need the full tree).
