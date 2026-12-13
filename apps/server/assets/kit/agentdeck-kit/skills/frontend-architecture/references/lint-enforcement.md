# Lint enforcement of the frontend doctrine

Structural rules hold on a gate, never on the agent's memory. Case (a real project): "types,
constants and helpers out of `.tsx`" lived in three prose places — code guidelines, the binding, a memory —
and the review still counted 14 inline component types, 62 module constants and 10 helpers. The linter was
the gate and did not check it; prose loses to the gate. **Ready configs live in this skill's `config/`**;
insert on consent (new devDeps), extend/override per project. Check versions against the tools' current
docs before installing.

## Ready files (`config/`)

| File                                                              | Purpose                                                                                                                                                      |
| ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `oxlintrc.json.txt` (copy as `.oxlintrc.json`)                    | oxlint: base set (ESLint + typescript-eslint recommended, ported rule by rule), hooks, named exports, file/folder naming, `.tsx` shape, `max-lines`, nesting |
| `oxlint-plugins.mjs`                                              | JS plugin `eslint-js`: the ESLint implementations oxlint lacks or diverges on                                                                                |
| `tsconfig.base.json.txt` (copy as `tsconfig.base.json`)           | Strict TS for TS 7 and 5.9 (`strict`, `noUncheckedIndexedAccess`, `verbatimModuleSyntax`) + relative path aliases                                            |
| `tsconfig.depcruise.json.txt` (copy as `tsconfig.depcruise.json`) | Alias map for dependency-cruiser (keeps `baseUrl`; TS 7 never reads it)                                                                                      |
| `.dependency-cruiser.cjs`                                         | FSD layer direction, cross-slice bans, public-API barrel, cycles, orphans                                                                                    |
| `oxfmtrc.jsonc.txt` (copy as `.oxfmtrc.jsonc`)                    | Formatting (oxfmt; unknown keys are accepted silently — mutant check in `migration.md`)                                                                      |

## What catches what

| Doctrine rule                                                                                                                                                                            | Tool                                                                                                                              |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| FSD layers downward only, no cross-feature / cross-entity                                                                                                                                | `.dependency-cruiser.cjs`                                                                                                         |
| External import only via `index.ts`; a slice's own segments free                                                                                                                         | `through-barrel-*` in `.dependency-cruiser.cjs`                                                                                   |
| No cycles, orphans                                                                                                                                                                       | `.dependency-cruiser.cjs`                                                                                                         |
| Named exports (ADR-003)                                                                                                                                                                  | `eslint-js/no-restricted-syntax` (ExportDefaultDeclaration)                                                                       |
| `.tsx` holds only the component + JSX                                                                                                                                                    | `eslint-js/no-restricted-syntax` selectors (`.tsx` block)                                                                         |
| Component files PascalCase                                                                                                                                                               | `unicorn/filename-case` (native)                                                                                                  |
| Slice folders PascalCase, `shared` segments kebab                                                                                                                                        | `check-file/folder-naming-convention` (JS plugin)                                                                                 |
| ~400 lines (signal, warn), nesting, hooks, `import * as`                                                                                                                                 | `max-lines`, `no-nested-ternary`, `no-lonely-if`, `react/rules-of-hooks`, `react/exhaustive-deps`, `import/no-namespace` (native) |
| Folder per component, fold at ≥2, satellites inside, no barrel in a component folder, one `.tsx` per directory, one importer per stylesheet outside `shared`, no cross-folder `composes` | `node <kit>/tools/fe-arch-check.mjs <src>` — cross-file shape no per-file linter sees                                             |

Install (project's manager, dev): `oxlint`, `eslint` + `typescript-eslint` (rule libraries for the
wrapper — ESLint itself never runs), `eslint-plugin-check-file`, `dependency-cruiser`, `typescript@5.9`
beside the `typescript7` alias.

## `.tsx` = component + JSX only (real-project precedent, 01.08/04.08.2026)

The `.tsx` override (`src/{app,pages,widgets,features,entities,shared}/**/*.tsx`; tests, stories and
`src/main.tsx` exempt in a later override) carries three selectors, written out in `.oxlintrc.json`:
types → `<Name>.types.ts` (top-level `TSInterfaceDeclaration`/`TSTypeAliasDeclaration`), lowercase
functions → `lib/`/`hooks/`, SCREAMING or camelCase consts → `<Name>.constants.ts`. JSON has no shared
constant: an override REPLACES `no-restricted-syntax`, it does not merge — so the `.tsx` block repeats the
default-export selector next to its own three (a `.tsx` default export went red only with that repeat,
proved 18.11). The const selector's camelCase branch (`[a-z]`) matters: until 04.08 only SCREAMING_CASE
was caught and camelCase helpers/objects slipped past. An override using a plugin rule lists the plugin
in its own `plugins`, or the rule is silently inert.

## A gate must be seen reading

A linter that reads nothing reports "no violations". One project (2026): dependency-cruiser v18 refused
the project's TypeScript 7 and returned a silent zero. Keep `typescript` 5.9 installed as the library
beside TS 7 — dependency-cruiser parses through it — and give it `tsconfig.depcruise.json`: without a
`tsConfig` every alias import stays unresolved and is skipped (the old reference config left all 10
alias imports of a planted fixture unresolved, 18.11). Before trusting any structural gate's green, plant one violation and watch it
go red (`tools/mustfail.mjs --mutate`). `fe-arch-check` exits 2 when it finds no component files at all.

`fe-arch-check <src> [--rules R1,R5] [--ignore <regex>] [--json]` — R1 one component per `.tsx` · R2 one
component `.tsx` per directory · R3 satellite beside its component · R4 no barrel in a component folder
(slice roots keep theirs) · R5 one importer per stylesheet outside `shared` · R6 `.tsx` = component only
(the selectors above, for projects without them — with the oxlint `.tsx` block in place pass `--rules`
without R6) · R7 no `composes` across folders (from `shared` licensed). Test harness dirs →
`--ignore '^test/'`. Calibrated 23.09.2026 on two real projects: structural rules 0 = one project's own
`architecture.test.ts` 74/74; the other's R5 38/38 against an independent importer count, both directions.

## Wiring into verification

Add to the project's check command (format → type-check → **oxlint** → `depcruise src` → test → build,
`tooling.md`) and CI; lint-staged runs `oxlint --no-error-on-unmatched-pattern` on staged files. A QA
check that every override's glob still matches files keeps a renamed folder from switching a block off.

## Conflict with an existing linter

Project has its own ESLint/Biome/Prettier → **project wins** (conflict protocol in SKILL.md). Blend in
only non-conflicting doctrine rules, contested ones on explicit consent; moving it to oxlint happens only on
request (`migration.md`). Linting cannot name-check `*.module.scss` — add `stylelint` separately if wanted.
