# Module: tooling (package manager, package.json, build, monorepo)

Greenfield floor below; an EXISTING project moves tools only on the human's explicit request →
`migration.md` (proof rules, one tool per step).

## Package manager

- **Idiom wins:** a lockfile exists → use its manager (`pnpm-lock.yaml`→pnpm,
  `package-lock.json`→npm, `yarn.lock`→yarn). Never mix, never swap without consent.
- **Greenfield → pnpm 12** (fast, strict, native workspaces). Pin the exact version:
  `"packageManager": "pnpm@12.21.0"` + `"engines": { "node": ">=22.12" }` — Vitest 5 declares
  `^22.12 || ^24 || >=26`, so odd 23/25 are unsupported (warn, don't block).
- `pnpm-workspace.yaml`: `allowBuilds` names every dependency with a build script (pnpm 12 refuses an
  unlisted one, `ERR_PNPM_IGNORED_BUILDS`); `verifyDepsBeforeRun: false` when scripts assume an explicit
  install. A global pnpm switches to the pin only from ≥10.34.5 / ≥11.10.0 — older breaks.

## package.json (conventions)

- Uniform scripts; **one verification command** `check` (format → type-check → lint → depcruise →
  test → build), e.g.:
  `"check": "oxfmt --check && node node_modules/typescript7/bin/tsc --noEmit && oxlint && depcruise src && vitest run && vite build"`.
  Formatter: `oxfmt`, pinned exact (pre-1.0), `"format": "oxfmt"`, `"format:check": "oxfmt --check"`;
  `sortPackageJson: false` in its config (migration.md §Formatter).
- **TypeScript dual install:** `"typescript": "^5.9.3"` stays as the LIBRARY (typescript-eslint rules
  in the oxlint wrapper, dependency-cruiser, Storybook, editors) + `"typescript7": "npm:typescript@7.0.2"`
  for `tsc`. TS 7 refuses `baseUrl` — `paths` relative (`config/tsconfig.base.json`).
- `"type": "module"`; correct `name/version/private`; dev and prod dependencies separated.
- Pull configs from the doctrine's `config/` via `extends`/import, never hand-copied.

## Build and tests (config/)

- `config/vite.config.ts` — Vite 8.3 + React; aliases in `resolve.alias` (in sync with tsconfig
  `paths`, no paths plugin); Rolldown `chunkOptimization.avoidRedundantChunkLoads: false`
  keeps lazy routes out of the entry chunk — re-measure the entry on every Vite upgrade.
- `config/vitest.config.ts` — Vitest 5.1 on top of `vite.config.ts` (`mergeConfig`, imported with
  its `.ts` extension); pins `clearMocks`, `fsModuleCache`, `reporters: ['default']`; coverage and
  dependency records only on a whole-suite run. Default runner Vitest; Jest present → idiom wins.
- `config/vitest-whole-suite.mjs` (+ `.d.mts`) — "whole suite or a part?" decided by vitest's own
  `parseCLI`, never a hand-kept flag list.
- Mid-work runs: `vitest run --since-last-run` (from the last whole run's dependency records);
  `--last-failed` with nothing failed exits 1 → add `--passWithNoTests`.
- Insert on consent, adapt plugins/paths to the project.

## Monorepo (know the shape first)

- **Detect:** `pnpm-workspace.yaml` / `workspaces` in package.json / `turbo.json` / `nx.json` → monorepo;
  otherwise a single package. project-onboard records it in the profile — read the profile first.
- **Config placement:** shared base at the root — ONE `.oxlintrc.json` (per-package globs in
  `overrides`), `tsconfig.base.json`, `.oxfmtrc.jsonc`; packages inherit
  via `extends`. No per-package copies. The kit ships the auto-discoverable ones as `config/*.txt`
  (`oxlintrc.json.txt`, `tsconfig.base.json.txt`, `tsconfig.depcruise.json.txt`, `oxfmtrc.jsonc.txt`) —
  copy without `.txt`, with the leading dot where the name has one.
- **Type-check per package:** each package's `type-check` script runs its own `tsc --noEmit`; the root
  runs them all at once: `pnpm -r --no-sort --workspace-concurrency=0 type-check`.
- **FSD per app package:** each app has its own `src/` with layers. Shared monorepo packages are separate
  workspace packages imported as dependencies (`@scope/ui`), never via relative paths.
- **Commands target the package** (`pnpm --filter <pkg> check`), not the whole world without need.
  Dockerfile context and paths follow the monorepo structure.

## Red flags

- Swapped the project's package manager/lockfile, or moved an existing project to new tools unasked.
- Copied configs instead of `extends`. Applied root rules to a monorepo as to one package (or vice versa).
- A narrowing flag (`--changed`, a file filter) run with coverage thresholds on — a part fails a
  threshold by definition.
- A gate trusted without a planted red (lint-enforcement.md §A gate must be seen reading).
