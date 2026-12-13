# Stage-13 proof task library (P2)

Agent-facing. Tasks the proof harness (P3, `tools/qa/proof-run.mjs`) hands the core on the frozen synthetic repos
(P1, `../repos/`). Schema = `library.types.ts`; loader + runners = `library.ts`; both checks = `library.test.ts`.
`v1/` is immutable after the stage commit — a new or changed task goes to `v2/`.

## Task folder `v1/<id>/`

| file                       | who sees it                  | what                                                             |
| -------------------------- | ---------------------------- | ---------------------------------------------------------------- |
| `task.json`                | harness                      | `LibraryTask`: prompt, repo, class, entry road, stop, budget     |
| `reference.patch`          | nobody at run time           | a correct solution; `git apply` on the base sha of `repo`        |
| `hidden/<repo path>.tmpl`  | evaluation only              | acceptance tests, copied into the tree after the run             |
| `hidden/expectations.json` | evaluation only              | review findings (`kind: review`) or plan coverage (`stop: plan`) |
| `mr.patch`                 | the reviewer, through the MR | `kind: review` only: the MR under review, applies on base        |

Ids: `<stack>-<class>-<nn>`, stack `ts` (synthetic TS packages), `go`, `py`, `be` (backend repo); class lower-case.

Hidden file naming = the repos rule: repo path + `.tmpl`, a path segment `dot_x` becomes `.x`. Name tests so they
cannot collide with a file the model might write: `proof-<id>.test.ts`, `proof_<id>_test.go`, `test_proof_<id>.py`.

## Prompt

Russian, the way the owner writes a task: short, imperative, the observable behaviour and the names a test needs
(a new function, a field, a message text) — never the approach, the files to edit or a hint at the reference.
Tracker keys `PROJ-<n>` on `tracker.example.com`; never a real company or product name.

## Class rubric (author label; the core's own classifier is compared against it in `run.json`)

A **unit** = one parallelisable piece of the plan: work a single agent can finish alone, in its own directory
(a package `packages/<p>`, the Go module `services/ledger`, the Python tool `tools/report`, or one layer of the
backend repo — `migrations/`+`schema/`, `internal/`), without waiting on another piece. `expectedUnits` counts
those pieces and is **capped by class**: S 1, M ≤ 2, L ≤ 3 (floors in the table). A sweep over N directories
(a rename across every package) splits into no more pieces than the cap, so it counts as the class cap — the
directories the reference touches are an upper bound, never the count.

| class | units | reach                                                       | size of `reference.patch` (non-test lines) |
| ----- | ----- | ----------------------------------------------------------- | ------------------------------------------ |
| S     | 1     | one package, ≤ 3 source files                               | ≤ ~60                                      |
| M     | 1-2   | ≤ 2 packages; an interface change or a new endpoint/command | ≤ ~250                                     |
| L     | 2-3   | ≥ 3 packages or ≥ 10 files; a cross-cutting sweep counts    | > ~250, or any sweep                       |

## Mechanical (`mechanical: true`)

Mirrors the core's own bar for a `mechanical` piece (`conductor/split-check/plan-contract.ts` demotes one without
`files`, `interface`, `check`): the prompt alone fixes **(1)** where the change lands (the files follow from the
named symbols), **(2)** the exact interface or output (names, message texts, formats, a rule like half-to-even),
and **(3)** a check that proves it (the existing suite + an obvious test). No design choice is left; two competent
authors would write the same diff modulo style. Renames, sweeps, table extensions, a swapped rounding rule, a
fixed output format are mechanical; a new endpoint with paging semantics or an error policy is not.

## Entry roads and stops

`launch` launch form · `queue` board queue at cap 1 (the three queue tasks are enqueued together) · `group` one of
three stub-tracker tickets launched as one group (`group: {id, ticket}`) · `inbox` labelled ticket through the
inbox autoQueue (`ticket`) · `plan` launch form with stop «до плана» (`stop: 'plan'`) · `review-link` a stub-forge
reviewer MR (`kind: 'review'`, `mr`) · `backend-launch` launch form on the backend repo. `stop: 'mr'` = run up to
the MR; for `kind: 'review'` it means up to the review posted on the MR.

## Budget = 2 × estimate

The core's own pre-launch estimate (`conductor/estimate/estimate.ts` → `economy/budget/estimate.ts`
`estimateFromHistory`) is history-only: a fresh core home answers `basis: 'no-history'`, `tokens: null`. So the
library carries a fixed fallback, computed by `budgetOf()` in `library.ts` and asserted by the lint:

- rate per unit: S 150 000 tokens / 20 min · M 250 000 / 35 · L 350 000 / 50
- factor: `kind: 'review'` 0.5 · `stop: 'plan'` 0.4 · otherwise 1
- estimate = `expectedUnits` × rate × factor
- budget.tokens = 2 × estimate rounded **up** to 10 000; budget.minutes = 2 × estimate rounded **up** to 5
- examples: S×1 → 300 000 / 40 · M×2 → 1 000 000 / 140 · L×3 → 2 100 000 / 300 · review S×1 → 150 000 / 20 ·
  plan M×2 → 400 000 / 60

Tokens are budget tokens (G10: input + cacheWrite + output, `economy/cost.ts` `budgetTokens`). [ESTIMATE] rates;
the P3 real smoke measures one S task — resize the rates (and every budget) before v1 freezes, never after.
`overBudget` is always `ask`.

## Hidden tests: how they run

`library.ts` derives every runner call from the hidden paths — no per-task script:

- `*.test.ts` → `pnpm exec vitest run <file>` in the nearest dir with `package.json`
- `*_test.go` → `go test ./<pkg dir>/` in the nearest dir with `go.mod`
- `test_*.py` → `python -m unittest <dotted module>` in the nearest dir with `pyproject.toml`

After the reference patch the same dirs also run their whole suite (`vitest run` / `go test ./...` /
`unittest discover -s tests -t .`) and their static check (`tsc -p tsconfig.json` / `go vet ./...`); TS files the
patch touches go through the repo's eslint. A reference that breaks a visible test must update that test.

Constraints that keep this cheap and honest:

- `reference.patch` and `mr.patch` never change dependencies (`package.json` deps, lockfile, `go.mod`, `go.sum`):
  the clone installs offline once.
- every hidden test is RED on base (a compile error of a missing symbol counts) and GREEN after `reference.patch`;
  for `kind: 'review'` also RED on base + `mr.patch` (the planted defects are real).
- patches are LF, made with `git diff` against the base sha (`git apply --check` must pass).

## Library lint (`library.test.ts`)

Required fields and enums, unique ids = folder names, budget = `budgetOf()`, `group`/`ticket`/`mr`/expectations
present exactly where the road needs them, Σ `expectedUnits` of `kind: 'code'` ≥ 20, mechanical ≥ 9, composition
TS S7 M6 L4 + Go S1 M1 + Python S1 + backend M2 = 22, entries launch 12 / queue 3 / group 3 / inbox 1 / plan 1 /
review-link 1 / backend-launch 1. Tests block group `core-proof-library`.

## Expected verifier findings (`task.json` → `verifier`)

A task whose reference must make the core's verifier raise something declares it:
`"verifier": { "kind": "verifier", "findings": [{ "class": "migration", "kind": "drop", "file": "<path>" }] }`.
`class` is a `CheckClass` with a finding shape (today only `migration`), `kind` a `MigrationFinding['kind']` — both
checked against the contracts unions (an exhaustive `Record`, so a new union member breaks `tsc`); `file` must be a
path of `reference.patch`. The lint also runs the real `destructiveFindings` over the file's added text and demands
the declared kind. Comparing with the run's `MigrationOutcome.findings` is the P3 harness's job.
