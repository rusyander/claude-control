# Gates and pipeline — §6 once, in CI's image when needed, red blocks the push; §11 not read

## When the full gate runs (§6)

ONCE per task, on the final tree: after §9 and §10 are closed and committed, right before the §8
push. Everything earlier takes narrow checks (SKILL.md §Working discipline). The runner memoises per
tree, so a green run on an unchanged tree is reused, never repeated. It runs again only after an
edit; an edit made after the MR — a reviewer thread, a §11 conflict — re-runs only the touched
packages' checks, unless the edit reaches a shared config, lockfile or contract, which takes the full
gate again. Two full runs with no edit between them is a red flag (stages.md).

**Scope is computed, not chosen** — the MR pipeline's own: what changed against the target branch plus
every dependent, never wider unless the user asks. Every red is fixed before the one push, the change's
own or not (a red the branch did not cause gets its own commit in the same MR and a line in the
report). `gate-run --affected` asks `<kit>/tools/affected.mjs`: zones = dirs with a manifest, edges = one manifest naming another,
dependents transitive; SCOPED runs each reached zone's own commands (a check only the workspace root
has — root-only lint — is inherited once). FULL whenever the scope cannot be proved, reason printed.
The map (`.agent/affected.map.json`) is generated on first use and rebuilt when manifests, lockfiles
or CI files move; human overrides live in `.agent/affected.json` (`alwaysFull`, `ignore`, per-zone
`commands`, `cheapSeconds`) and survive every rebuild. A green FULL run records its duration — under
`cheapSeconds` (180) the next verdict is FULL, the scope not being worth a miss. A changed zone with
no derivable command is FULL plus a hint naming the override. The review (§9) and the live run (§10)
follow the same map: the zones it names are the radius. **T3 runs `--full`** — a scoped verdict is a
proof about dependents, and T3 is exactly where that proof is not trusted.
**Tests block on** (`.agent/tests/` exists): a test gate carries `{junit}` —
`"test=npx vitest run --reporter=default --reporter=junit --outputFile.junit={junit}"` — and gate-run
imports that report into the block (CLI from `--tests-cli`, `AGENTDECK_TESTS_CLI` or the kit's own
checkout). The gate's own run is the record; a second `tests-cli run` of the same suite is a repeat.

```bash
node <kit>/tools/gate-run.mjs --affected --ticket PROJ-777 "lint=npm run lint" "test=npm run test:ci"
```

## A project gate tool — it IS the gate (§6)

A project that ships its own gate driver (the facts name it — e.g. a `check-ticket.mjs` that picks
gates from the changed files, writes the `06-gates` row itself and memoises per content) is run
as-is: it is the verdict, `gate-run` is not wrapped around it, and its scope rules stand (it already
narrows to the touched packages). Its autofix sibling (`npm run check` and the like) is never the
verdict. The same once-per-tree law holds: green on unchanged content is reused; a second
machine-wide run waits for the first rather than doubling the load. No such tool → `gate-run`.

## A gate the local machine cannot run (§6)

It is REPRODUCED, not skipped — wrong runtime major, a missing interpreter, a toolchain that will not
build here. Rebuild CI's own job in its own image (`docker run --rm --label claude.ephemeral=1` on
the image and commands the CI config names) and say in the report that it ran there, not locally. A
gate recorded `skip` because the laptop lacks the runtime is an untested change wearing a green row.

The same holds for every piece: one only the LOCAL machine lacks is not a missing piece — reproduce it
in CI's image before calling it absent (§14, discovery.md §What degrades).

## A red gate blocks (§6)

Nothing is pushed or undrafted on a red row; local commits stay free. An escape (`Docs-Impact: none —
<reason>`, `Tests-Impact: none — …`) is an INPUT the gate reads: it goes into the commit message
first, the gate is re-run, and only its green verdict counts. «Red, escape planned» or «red,
explained in the MR» is still red — the gate reads the commit, not the reasoning.

## Pipeline (§11) — not read

The user reads CI themselves and reports a red job; a rerun is cheap. So: no read, no polling loop,
no `sleep`, no background watcher, no turn spent waiting — `11-pipeline skip "not read"`. A read
happens only when the user asks for one, and is then a snapshot: `created` / `pending` / `running` is
recorded as that state, and only `success` on the head sha may be called green or stamped
`11-pipeline ok`. The undraft and review move never wait on it (§12).

## Target branch (§11) — only a conflict moves the MR

The MR conflicts with the target → `fetch`, `rebase` onto it, the touched packages' checks, `push
--force-with-lease` to this ticket's own branch (git-guard treats the lease as an ordinary push; a
bare `--force` is refused). No conflict → the MR is not updated however far the trunk moved: the
user updates it on their own word — chasing the trunk re-runs the gate around the clock.

## Red jobs (§11) — when the user reports one

Classify every red job before saying anything about it:

- **my code or a skipped gate** → fix, the touched packages' checks (full gate if the cause is
  shared), push; never dismissed as flakiness;
- **the runner died** → retry once; a second infra death on the same job is reported, not retried
  (Stop and ask).

A pipeline is found by `ref` or the FULL 40-char sha, never a short one: a short sha returns `[]`,
and `[]` means the query missed, not «no pipeline». A red job's log is read from the END
(`limit` 300, then paging backwards): test runners print their failure summary there; guessed
offsets once cost seven reads for one failure.

## A green pipeline is only as wide as its `rules:`

Before quoting it as evidence, read the CI config's conditions, not just the job list: a suite gated
on the trunk branch, on a `changes:` mask or on a manual trigger simply does not exist in this MR's
pipeline, so green says nothing about it. The report NAMES the gates CI did not run on this branch
and what covered them instead (usually §6 run locally or in CI's image).

Observed 22.09.2026: a repo whose Go and Python unit tests were `$CI_COMMIT_BRANCH == "main"` only —
every backend-only MR merged with its suite never executed, under a green pipeline.
