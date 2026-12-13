# Module: Flutter enforcement — analyzer, arch tests, migration

Structure holds only on a gate (same lesson as `lint-enforcement.md`). The Dart analyzer covers style
and imports inside a package; it does NOT cover folder layout, layer direction or cross-package `src/`
imports inside a workspace. So a project adds **architecture tests**: pure-Dart scanners under
`test/architecture/`, run by the normal test command.

## Analyzer

- `very_good_analysis`, or `flutter_lints` + `strict-casts`, `strict-inference`, `strict-raw-types`.
- Required: `always_use_package_imports`, `directives_ordering`, `file_names`,
  `prefer_const_constructors`, `depend_on_referenced_packages`.
- Edit hook: `dart analyze --fatal-infos` on the edited file; repo-wide `flutter analyze` in the gate.

## Architecture tests — the shape every one follows

1. **Scanner over source text.** Walk `lib/`; regex over directives and class headers; skip comments,
   multi-line strings and generated files (`*.g.dart`, `*.freezed.dart`, l10n output). No analyzer
   dependency.
2. **`scanner rules` group** — one in-memory red plant per rule clause yields a finding, a green twin
   beside it. A check that cannot go red is decoration.
3. **`discovery` group** — minimum counts of modules, units, import edges. A scanner that finds nothing
   passes everything.
4. **`the tree` group** — zero findings, listed per package. A baseline list only during a migration,
   only shrinking, with a stale-entry test; the target is no list.
5. **Scope env var** for staged migrations (`<APP>_ARCH_SCOPE=packages/feature_x`): findings filtered by
   the violating file's path; an empty scope fails.
6. **Tree plant before trusting green**: drop a violating file into the real tree, see red, delete it,
   see green, keep both outputs.

| Rule                                                                               | Check                                                       |
| ---------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| Skeleton, names, suffix → folder                                                   | `module_layout_test`                                        |
| Folder per unit, privacy, nearest common folder                                    | `unit_folder_test`                                          |
| Line budgets, directory cap, one public type                                       | `file_shape_test`                                           |
| Package layering, no cross-package `src/`, barrels, layer direction, domain purity | `import_direction_test` (+ `depend_on_referenced_packages`) |
| Zero mock code in production                                                       | `prod_zero_mock_test`                                       |
| Generated files current                                                            | codegen `--check` in the gate                               |

## Migrating an existing tree

- Moves driven by a map file + a mover script: `git mv`, rewrite `import`/`export`/`part` URIs,
  re-sort directives, `dart format`.
- **Fidelity check**: every renamed file equals its old blob apart from directive lines; intentional
  edits are listed.
- One commit per package. Parallel lanes get disjoint packages and their own worktrees (a shared index
  mixes commits). Cross-package type renames run last, sequentially, after a collision check.
- Goldens prove pixels unchanged; the full suite and a debug build close the migration.

## Red flags

- A structural rule that lives only in prose.
- An arch test with a hard-coded offender list and no stale-entry test.
- An arch test without a red plant.
- `implementation_imports` trusted inside a workspace.
