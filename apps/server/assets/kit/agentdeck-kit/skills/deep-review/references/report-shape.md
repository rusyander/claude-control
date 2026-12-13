# Report shape — the findings file, the digest, the handoff

A **work list**, not prose: a fix agent picks it up unattended, so every finding is self-contained
(path, line, evidence, fix, status) under a stable id. Its length follows the findings — what the diff
does not show, and nothing that restates it.

## Where it goes, and what the hook refuses

`.agent/reviews/<scope-slug>.agent.md`, slug = branch, MR iid or module path. Structured keys and
values below are fixed English tokens (the tools parse them); the prose under them — theses, reasons,
fixes — is in the user's language. **Written by `review-merge.mjs assemble`** (SKILL §7): the
`review-plan.mjs skeleton` with every header line below, the computable ones filled, then the `--fill
header.md` applied — each `**Key:** value` line replaces the skeleton's, each `## Section` body lands
under that heading — then the gate; refused → `<out>.draft.md` plus the problems, never a file at the
guarded path. `header.md` carries only what no tool computes — title, current head, `Radius`,
`Coverage`, `Acceptance`, `Verified`, `Live`, `Taken on trust`, and the sections "What was checked",
"Verdict on the stated", "Out of scope", "Done well". Assemble builds the skeleton, fills `Ledger`,
`Passes` / `Classes` from the lanes, `Dropped` from the kills, renumbers F-01… (🔵 first), computes
`Summary` / `Score`, and runs the report gate: refused → fix `header.md` and rerun. A run without lanes
starts from `node <kit>/tools/review-plan.mjs skeleton --plan
<plan.json> --tier <T>` (a `plan --scratch none` sizes only) and fills its `⟨fill: …⟩` blanks in one
Write. The guard checks the file at Write, and at Stop when a shell command wrote it. Refused: a missing `Tier` · `Radius` · `Verified` · `Taken on trust` · `Score`; a
finding without `Where` / `Axis` / `Status` (a one-line 🟢 carries them inline, §6); a 🔴/🟡 without
`Evidence`; ≥ 2 lanes with a `Coverage` naming neither found / N̂ ("found 31, estimate ≈52") nor
"coverage unknown"; a `Ledger` with a bare planned "rounds N" instead of "rounds k of N" (k rounds run
— fewer than N is a coverage gap); T2 with a `Live` line naming
fewer than two variation classes and no "not run — <why>"; a T2 🔴/🟡 naming no rung (`L1`…`L4`, or
`L0 — <why>`); T1/T2 without `Coverage`, without all eight `Passes` keys, without a counted
`Acceptance` or `Ledger`, an `Acceptance` without the description count, or with a `Classes` line
short of its six keys; "no blocking findings", LGTM
or "ready to merge" while `Coverage` names a gap or `Ledger` counts short; a pass that struck nothing
and says nothing (`**Dropped:** none — <why>`). An `Edit` of an older report may only fail to remove
what the file has.

**A second review of the same scope reuses the file** — ids stay, closed ones keep status and reason,
new ones continue the numbering; a `fixed` it meets is confirmed the way it was opened.

## Order — the reader stops early, so order is the deliverable

1. **What was checked** — the coverage ledger per zone, one verdict row per radius consumer (`checked
   at file:line` · `unaffected, because …` · `not checked`), the acceptance matrix, the commands run.
   Each candidate that died under proof: one `- ✗` line naming the paths its defence covered.
2. **Verdict on the stated** — does it do what the MR says; bugs genuinely fixed, with evidence.
3. **Findings** — the 🔵 security block first, then 🔴 · 🟡 · ❓.
4. **Out of scope** — what the surrounding code revealed; same format, ids continue.
5. **Done well** — one or two items, honestly.
6. **Nits** — every 🟢, ONE line each, fields inline (the guard reads exactly this; a heading block is
   accepted too, never needed):
   `- F-NN 🟢 <thesis> — **Where:** \`file:line\` · **Axis:** <axis> · **Status:** open`.
   A bold field line right under it (`- **Thread:** …`) stays that nit's. Only 🟢: a one-line 🔴/🟡/❓
   is refused — they owe `Evidence` and the card fields below.

## Skeleton

```markdown
# Review: <what was reviewed> — <base: sha / branch>

**Base:** <base sha> · **reviewed head:** <reviewed head> · **current head:** <head now>
**Tier:** T2 — lifted by: access and ownership (`middleware/auth.go`), code without a test beside it
**Radius:** consumers 7 · entry points 2 · over the cap 0 — a verdict for each in "What was checked"
**Coverage:** api-gateway fully · admin-ui partly (`pages/Users/*` not read) · helm not read; radius
209/209, not searched 0; lanes 4 — found 31, estimate ≈52
**Passes:** promises — exit table, F-03 · config — `values.yaml` 14 keys × 0/empty · parse — n/a: no
new parsers (`rg 'Unmarshal|parse'` 0) · registries — role×action 6×9 · deviance — 3 queries to
`sessions` · claims — detector differential 1125 lines · history — `git log -S'maskAll'` · attacker —
long input, `%2F`, replay
**Acceptance:** 14 criteria — met 9 · partly 2 · not met 1 · uncheckable 1 · out of frame 1 · description 6
claims — true 3 · partly 1 · false 1 · uncheckable 1
**Ledger:** 461/461 files · lanes 4 · rounds 3 of 3 · remainder estimate ≈6 (`review-plan.mjs check`)
**Classes:** siblings — `rg 'limit' svc/send.go` 2 → F-01 · parity — 3 calls compared · hang — n/a:
response holds no one-time data · before gate — `limiter.go:40` · environment — n/a · contract —
`openapi.yaml:88`
**Verified:** <commands actually run; files actually read>
**Live:** <two variations of DIFFERENT classes — delay · role without the right · empty state · bad
input; or "not run — <why>">
**Taken on trust:** <what could not be checked and why>
**Summary:** 🔴 4 · 🟡 6 · 🟢 3 — blocking: F-01, F-04, F-07, F-11
**Score:** raised 17 · published 13 · confirmed by author <after replies>
```

`Passes` answers SKILL §3 key by key — the command, the table or `file:line`, or "n/a — <the search
showing no trigger>"; `Classes` answers axis-1 §Six miss classes the same way. Assemble composes both
from the lanes' `## Passes` (non-n/a answers first, up to three per key, each with its lane, a lane's
C-id turned into its F-id); a key no lane answered stays a blank, and a fill line replaces the whole
line.

<example>
```markdown
## F-02 🟡🔵 The block is lifted by `AttemptWindow`, not by `BlockDuration`

- **Where:** `shared-security/bruteforce/bruteforce.go:131-135`
- **Axis:** correctness
- **Evidence (L1 — run):** `MaxAttempts=3`, `AttemptWindow=200ms`, `BlockDuration=10s`:
  ```
  after 3 failures: IsBlocked=true, BlockDurationRemaining=10s
  after 250ms + one more failure: IsBlocked=false (BlockDuration=10s still running)
  ```
- **Why it matters:** resetting the attempt window also clears `isBlocked` — on production defaults
  the attacker lifts the block with their own next attempt.
- **Fix:** `if !info.isBlocked && time.Since(info.firstAt) > p.attemptWindow { … }`
- **Status:** open

## Nits

- F-14 🟢 `data` says nothing about the content — `sessions` — **Where:** `ui/SessionList.tsx:12` · **Axis:** style · **Status:** open

```
</example>

Every 🔴/🟡/❓ also carries **Code** (lines quoted from head), **How it was found** (numbered steps) and
**How to reproduce** (command + expected vs actual) — the fields the forge card of
[gitlab-publish.md](gitlab-publish.md) §5 is assembled from; a thread is built from the file, never
rewritten.

The thesis is a claim, not a topic; the evidence is pasted output; the fix is code. A security finding
carries both marks and sits in the security block. A ❓ keeps the shape — the question in place of
**Why it matters**, the settling investigation in place of the fix.

## Status and the computed lines

Ids are never reused: user, fix agent and MR threads share the name. `Status`, owned by the fix agent
afterwards: `open` → `accepted` (the author agreed in the thread — written by `review-sync`,
unverified) → `fixed` (the evidence re-ran; what changed, no commit) | `rejected` (why) | `deferred` |
`closed` (a ❓ answered). `fixed` is closed the way the finding was opened — rerun, requote, re-grep.

`Summary` and `Score` are **computed**: `node <kit>/tools/review-score.mjs <report> --write`, and the
hook refuses a header contradicting the file. With a gap in `Coverage`, `Summary` reads "blocking: none
in what was read — coverage incomplete". `raised` = findings + every `- ✗` line; `published` =
findings with `- **Thread:** <url>` (added when the thread exists); `confirmed by author` = published
at `accepted` or `fixed`.

What happens to the file afterwards: [handoff.md](handoff.md).
```
