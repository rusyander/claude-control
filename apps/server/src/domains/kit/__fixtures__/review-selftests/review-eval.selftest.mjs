// review-eval: the regression set. What is pinned: lane prompts carry the spawn tokens and never a word
// of the truth (a leaked item makes the run a quiz, not an eval); the judge sees every item; scoring
// refuses ids outside the truth, counts partial apart from matched, and writes a history row whose
// delta names the previous run; harvest keeps no reviewer name and drops rows triaged "not a miss";
// a void row is never a baseline, a gain inside the base skill's noise is not claimed, two judges must
// agree for a match, a skill text carrying a truth location or ticket voids the row, held-out cases
// print counts only, eval.md stays outside the fingerprint; without --skill the kit's own deep-review
// beside the tool is measured, whatever the working directory.
// Ported from the personal layer's tools/tests/review-eval.test.mjs; the tool comes from REVIEW_EVAL_TOOL.
import { spawnSync } from 'node:child_process';
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  rmSync,
  readFileSync,
  readdirSync,
  existsSync,
} from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { pathToFileURL } from 'node:url';

const TOOL = process.env.REVIEW_EVAL_TOOL;
if (!TOOL) throw new Error('REVIEW_EVAL_TOOL is not set');
const E = await import(pathToFileURL(TOOL).href);
let pass = 0;
const fails = [];
const check = (name, ok, detail = '') => {
  if (ok) pass++;
  else fails.push(`${name}${detail ? ': ' + detail : ''}`);
  console.log(`${ok ? 'ok  ' : 'FAIL'}  ${name}`);
};
const root = mkdtempSync(path.join(os.tmpdir(), 'review-eval-'));
process.on('exit', () => rmSync(root, { recursive: true, force: true }));
const evals = path.join(root, 'evals');
// cwd = a bare temp dir: the tool must not look for the skill under the working directory
const run = (...a) =>
  spawnSync(process.execPath, [TOOL, ...a, '--evals', evals], { encoding: 'utf8', cwd: root });

const GT = [
  '# case t1',
  '',
  '- A1 [block] guard.go:737 — ruleset change with a failed history rescan fails open',
  '- A2 endpoints.ts:282 — route params reach the API path unencoded',
  '- B1 [block] PolicyTab:152 — cancel keeps dirty values after save',
  '- B2 TopRules:41 — raw reason codes shown to the user',
  'free text that is not a row',
].join('\n');
// the reviewed repo: base, then a head touching both zones and one file outside them
const repo = path.join(root, 'repo');
mkdirSync(repo);
const git = (...a) => spawnSync('git', ['-C', repo, ...a], { encoding: 'utf8' }).stdout.trim();
git('init', '-q');
git('config', 'user.email', 't@t');
git('config', 'user.name', 't');
writeFileSync(path.join(repo, 'README'), 'x\n');
git('add', '-A');
git('commit', '-qm', 'base');
const BASE = git('rev-parse', 'HEAD');
for (const f of ['svc-a/guard.go', 'ui-b/Tab.tsx', 'other/skip.go']) {
  mkdirSync(path.join(repo, path.dirname(f)), { recursive: true });
  writeFileSync(path.join(repo, f), 'line\n'.repeat(20));
}
git('add', '-A');
git('commit', '-qm', 'head');
const HEAD = git('rev-parse', 'HEAD');

function mkcase(id, gt = GT) {
  const dir = path.join(evals, id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    path.join(dir, 'case.json'),
    JSON.stringify({ id, repo, base: BASE, head: HEAD, zones: ['svc-a/', 'ui-b/'], note: 'test' }),
  );
  writeFileSync(path.join(dir, 'gt.md'), gt);
  return dir;
}
const dir = mkcase('t1');
const j = (o) => {
  const f = path.join(root, `j${Math.random()}.json`);
  writeFileSync(f, JSON.stringify(o));
  return f;
};

// 1. case loading
{
  const c = E.loadCase(evals, 't1');
  check(
    'load: 4 rows, 2 blocking, prose ignored',
    c.gt.length === 4 && c.gt.filter((g) => g.block).length === 2,
    JSON.stringify(c.gt),
  );
  mkcase('dup', GT + '\n- A1 x.go:1 — again');
  check(
    'load: duplicate id refused',
    /duplicate truth id A1/.test(run('judge-prompt', 'dup', '--reports', 'a.md').stderr),
  );
  mkcase('empty', '# nothing here\n');
  check('load: no rows refused', run('judge-prompt', 'empty', '--reports', 'a.md').status === 2);
}

// 2. lane prompts: tokens in, truth out
{
  const runDir = path.join(root, 'run1');
  const r = run('prompt', 't1', '--dir', runDir);
  const files = readdirSync(runDir)
    .filter((f) => f.startsWith('prompt-lane-'))
    .sort();
  const texts = files.map((f) => readFileSync(path.join(runDir, f), 'utf8'));
  const plan = JSON.parse(readFileSync(path.join(runDir, 'plan', 'plan.json'), 'utf8'));
  const cloneHead = spawnSync('git', ['-C', path.join(runDir, 'clone'), 'rev-parse', 'HEAD'], {
    encoding: 'utf8',
  }).stdout.trim();
  check(
    'prompt: clone at head, source untouched',
    r.status === 0 && cloneHead === HEAD && git('status', '--porcelain') === '',
    r.stdout + r.stderr,
  );
  check(
    'prompt: plan covers the zones only',
    plan.files.length === 2 && !plan.files.includes('other/skip.go'),
    JSON.stringify(plan.files),
  );
  check(
    'prompt: one file per plan lane',
    files.length === plan.lanes.length &&
      files.join() === plan.lanes.map((l) => `prompt-lane-${l.id}.txt`).join(),
    files.join(),
  );
  check(
    'prompt: spawn tokens in every prompt',
    texts.length > 0 &&
      texts.every((t) => t.includes('[no-subagents]') && t.includes('[return-format]')),
  );
  check(
    'prompt: range and zones',
    texts.every(
      (t) => t.includes(`base ${BASE}`) && t.includes(`head ${HEAD}`) && t.includes('svc-a/,ui-b/'),
    ),
  );
  check(
    'prompt: each lane named with its own ledger check',
    plan.lanes.every(
      (l, k) =>
        texts[k].includes(`you are lane ${l.id}:`) &&
        texts[k].includes(`/lane-${l.id}.md\` reports`),
    ),
    texts[0],
  );
  check(
    'prompt: the kit tool path, never a personal one',
    texts.every(
      (t) => t.includes('node <kit>/tools/review-plan.mjs check') && !t.includes('~/.claude'),
    ),
  );
  const again = run('prompt', 't1', '--dir', runDir);
  check('prompt: rerun reuses the clone', again.status === 0, again.stderr);
  const leak = E.loadCase(evals, 't1')
    .gt.flatMap((g) => [g.what, g.where])
    .filter((s) => texts.some((t) => t.includes(s)));
  check('prompt: not one truth string leaks', leak.length === 0, leak.join(' | '));
  check(
    'prompt: the truth dir is named out of bounds',
    texts.every((t) => /\.agent\/evals\/\*\*/.test(t)),
  );
}

// 3. judge prompt sees every item
{
  const r = run('judge-prompt', 't1', '--reports', 'lane-1.md,lane-2.md');
  check(
    'judge: every id, the block tags, the reports, the tokens',
    ['A1 [block]', 'A2 ', 'B1 [block]', 'B2 '].every((s) => r.stdout.includes(s)) &&
      r.stdout.includes('lane-1.md, lane-2.md') &&
      r.stdout.includes('[no-subagents]') &&
      r.stdout.includes('[return-format]'),
    r.stdout,
  );
}

// 4. scoring
{
  const bad = run('score', 't1', '--judge', j({ matched: { Z9: ['x#F1'] } }), '--label', 'bad');
  check(
    'score: an id outside the truth → exit 2, nothing written',
    bad.status === 2 && /Z9/.test(bad.stderr) && !existsSync(path.join(dir, 'history.jsonl')),
    bad.stderr,
  );
  const r1 = run(
    'score',
    't1',
    '--judge',
    j({
      matched: { A1: ['lane-1.md#F3'], A2: [] },
      partial: { B2: ['lane-2.md#F1'], A1: ['lane-2.md#F2'] },
      beyond: [{ ref: 'lane-1.md#F9' }, { ref: 'lane-2.md#F4' }],
    }),
    '--label',
    'first',
  );
  const h1 = E.history(dir);
  check(
    'score: 1/4, blocking 1/2, empty ref list is no match',
    r1.status === 0 && h1[0].matched === 1 && h1[0].blocking === 1 && h1[0].blockingTotal === 2,
    r1.stdout + r1.stderr,
  );
  check('score: partial excludes a matched id', h1[0].partial === 1, JSON.stringify(h1[0]));
  check(
    'score: beyond counted, missed blocking named',
    h1[0].beyond === 2 && h1[0].missedBlocking.join() === 'B1',
    JSON.stringify(h1[0]),
  );
  check('score: row carries the skill fingerprint', /^[0-9a-f]{10}$/.test(h1[0].skill));
  const kitSkill = path.join(path.dirname(TOOL), '..', 'skills', 'deep-review');
  check(
    'score: without --skill the kit deep-review beside the tool is measured',
    h1[0].skill === E.fingerprint(kitSkill),
    `${h1[0].skill} vs ${E.fingerprint(kitSkill)}`,
  );
  const r2 = run(
    'score',
    't1',
    '--judge',
    j({ matched: { A1: ['a'], B1: ['b'], B2: ['c'] } }),
    '--label',
    'second',
  );
  check(
    'score: delta against the previous run',
    /3\/4 \(\+2\) · blocking 2\/2 \(\+1\)/.test(r2.stdout) && /vs «first»/.test(r2.stdout),
    r2.stdout,
  );
  const list = run('list');
  check(
    'list: last score shown',
    /t1: 4 items \(2 blocking\) · last 3\/4 blocking 2\/2 «second»/.test(list.stdout),
    list.stdout,
  );
  check(
    'list: a broken case is named, not fatal',
    /dup: invalid — duplicate truth id A1/.test(list.stdout),
    list.stdout,
  );
}

// 5. fingerprint follows the skill text
{
  const sk = path.join(root, 'skill');
  mkdirSync(path.join(sk, 'references'), { recursive: true });
  writeFileSync(path.join(sk, 'SKILL.md'), 'one');
  writeFileSync(path.join(sk, 'references', 'a.md'), 'ref');
  const f1 = E.fingerprint(sk);
  writeFileSync(path.join(sk, 'references', 'a.md'), 'ref changed');
  check('fingerprint: a reference edit changes it', E.fingerprint(sk) !== f1);
}

// 6. harvest from a review-sync report
{
  const report = path.join(root, 'mr-1.agent.md');
  writeFileSync(
    report,
    [
      '# review',
      '',
      '## Found by others',
      '',
      'Threads of other reviewers …',
      '',
      '- @j.doe · `svc/guard.go:737` · open · "rescan failure leaves history unmasked, cc @m.roe" — https://git/x/-/merge_requests/1#note_101',
      '  not a miss: out of scope for this MR',
      '- @m.roe · `ui/Tab.tsx:152` · closed · "cancel does not revert" — https://git/x/-/merge_requests/1#note_102',
      '  class: parity',
      '',
      '### General comments — no position in the diff, not misses',
      '',
      '- @j.doe · general · open · "overall looks fine" — https://git/x/-/merge_requests/1#note_103',
      '',
      '## Next section',
      '- @x.y · `a.go:1` · open · "not in the section" — u#note_104',
    ].join('\n'),
  );
  const dry = run('harvest', report, '--case', 't1');
  check(
    'harvest: one row kept (triaged "not a miss" and general dropped)',
    /1 rows, 1 new/.test(dry.stdout) &&
      dry.stdout.includes(
        'ui/Tab.tsx:152 — cancel does not revert (note_102) · triage: class: parity',
      ),
    dry.stdout + dry.stderr,
  );
  check('harvest: no reviewer name anywhere', !/j\.doe|m\.roe|x\.y/.test(dry.stdout), dry.stdout);
  run('harvest', report, '--case', 't1', '--write');
  const again = run('harvest', report, '--case', 't1', '--write');
  const cand = readFileSync(path.join(dir, 'candidates.md'), 'utf8');
  check(
    'harvest --write: appended once, deduped by note',
    /1 rows, 0 new/.test(again.stdout) && cand.split('note_102').length === 2,
    cand,
  );
  check(
    'harvest: a name inside the excerpt is masked',
    E.harvest('## Found by others\n- @a.b · `x.go:1` · open · "ask @c.d" — u#note_1').at(0)
      ?.what === 'ask @…',
  );
}

// 7. baseline, noise, gate: a void row is never compared against, a gain inside the noise is not claimed
{
  const r = (matched, blocking, o = {}) => ({
    label: `m${matched}`,
    skill: 's1',
    matched,
    blocking,
    ...o,
  });
  const rows = [r(5, 2), r(3, 2), r(9, 4, { void: 'contaminated' })];
  check('baseline: last clean row, void skipped', E.baseline(rows).label === 'm3');
  const n = E.noise(rows, 's1');
  check(
    'noise: spread of clean runs of one skill',
    n.runs === 2 && n.matched === 2 && n.blocking === 0,
    JSON.stringify(n),
  );
  check('noise: another skill → 0 runs', E.noise(rows, 's2').runs === 0);
  const base = r(5, 2);
  const two = { runs: 2, matched: 2, blocking: 0 };
  check(
    'gate: blocking fall fails',
    E.gate(r(9, 1), base, two).ok === false && /blocking -1/.test(E.gate(r(9, 1), base, two).text),
  );
  check('gate: recall fall of 2 fails', E.gate(r(3, 2), base, two).ok === false);
  check('gate: recall fall of 1 holds', E.gate(r(4, 2), base, two).ok === true);
  check(
    'gate: gain inside noise is not an improvement',
    /within noise ±2 .* not an improvement/.test(E.gate(r(7, 2), base, two).text),
  );
  check(
    'gate: gain past noise is claimed',
    /beyond noise ±2/.test(E.gate(r(8, 2), base, two).text),
  );
  check(
    'gate: one base run → gain unproven',
    /unproven/.test(E.gate(r(8, 2), base, { runs: 1, matched: 0 }).text),
  );
  check('gate: void row is not gated', E.gate(r(8, 2, { void: 'x' }), base, two).ok === null);
  check(
    'gate: judge count change is named',
    /judges 1→2/.test(E.gate(r(5, 2, { judges: 2 }), base, two).text),
  );
}

// 8. two judges: matched only when both match, the split kept as partial
{
  const { judge, split } = E.mergeJudges([
    { matched: { A1: ['a#1'], B1: ['a#2'] }, beyond: [{}, {}, {}] },
    { matched: { A1: ['b#1'] }, partial: { B1: ['b#2'], A2: ['b#3'] }, beyond: [{}] },
  ]);
  check('judges: agreed id matched', Object.keys(judge.matched).join() === 'A1');
  check(
    'judges: one-judge match → partial and split',
    !!judge.partial.B1 && split.join() === 'B1',
    JSON.stringify({ judge, split }),
  );
  check('judges: partial of either stays partial', !!judge.partial.A2);
  check('judges: beyond = the most cautious count', judge.beyond.length === 1);
  check(
    'judges: a single judge passes through',
    E.mergeJudges([{ matched: { A1: ['x'] } }]).judge.matched.A1[0] === 'x',
  );
}

// 9. skill text vs truth, fingerprint scope, CLI wiring
{
  const sk = path.join(root, 'skill2');
  mkdirSync(path.join(sk, 'references'), { recursive: true });
  const c2dir = mkcase(
    't2',
    '- A1 [block] guard.go:737 — keepDirtyValues kept after save (PROJ-1035)\n- A2 a.ts:9 — plain words only\n',
  );
  const c2 = E.loadCase(evals, 't2');
  const t = E.truthTokens(c2);
  check(
    'tokens: location + ticket hard, identifier soft',
    t.hard.sort().join() === 'PROJ-1035,guard.go:737,a.ts:9'.split(',').sort().join() &&
      t.soft.join() === 'keepDirtyValues',
    JSON.stringify(t),
  );
  writeFileSync(path.join(sk, 'SKILL.md'), 'check guard.go:7371 and xa.ts:90 and useState');
  check(
    'leaks: a longer location is not a hit',
    E.skillLeaks(c2, sk).hard.length === 0,
    JSON.stringify(E.skillLeaks(c2, sk)),
  );
  writeFileSync(
    path.join(sk, 'references', 'r.md'),
    'no resetOptions.keepDirtyValues; see guard.go:737.',
  );
  const lk = E.skillLeaks(c2, sk);
  check(
    'leaks: reference text scanned, hard and soft found',
    lk.hard.join() === 'guard.go:737' && lk.soft.join() === 'keepDirtyValues',
    JSON.stringify(lk),
  );
  const f1 = E.fingerprint(sk);
  writeFileSync(path.join(sk, 'references', 'eval.md'), 'eval procedure');
  check('fingerprint: eval.md is outside the skill text', E.fingerprint(sk) === f1);
  writeFileSync(path.join(sk, 'references', 'eval.md'), 'guard.go:737');
  check(
    'leaks: eval.md is not scanned either',
    E.skillLeaks(c2, sk).hard.join() === 'guard.go:737',
  );

  const s1 = run(
    'score',
    't2',
    '--judge',
    j({ matched: { A1: ['x'] } }),
    '--label',
    'tuned',
    '--skill',
    sk,
  );
  const h = E.history(c2dir);
  check(
    'score: hard leak voids the row, says so',
    h[0].void?.includes('guard.go:737') &&
      /void \(skill text carries truth/.test(s1.stdout) &&
      h[0].leakWarn?.join() === 'keepDirtyValues',
    s1.stdout + s1.stderr,
  );
  const clean = path.join(root, 'skill3');
  mkdirSync(clean);
  writeFileSync(path.join(clean, 'SKILL.md'), 'review the code');
  const runPlan = JSON.parse(readFileSync(path.join(root, 'run1', 'plan', 'plan.json'), 'utf8'));
  const s2 = run(
    'score',
    't2',
    '--judge',
    j({ matched: { A2: ['x'] } }),
    '--label',
    'clean',
    '--skill',
    clean,
    '--dir',
    path.join(root, 'run1'),
  );
  const h2 = E.history(c2dir);
  check(
    'score: void row is no baseline → first clean row',
    /this is the baseline/.test(s2.stdout) && !/vs «tuned»/.test(s2.stdout),
    s2.stdout,
  );
  check(
    'score: lanes recorded from the run plan',
    h2[1].lanes === runPlan.lanes.length && h2[1].judges === 1 && !h2[1].void,
    JSON.stringify(h2[1]),
  );
  const s3 = run(
    'score',
    't2',
    '--judge',
    j({ matched: { A2: ['x'] } }),
    '--label',
    'manual',
    '--skill',
    clean,
    '--void',
    'self-judged',
  );
  check(
    'score: --void <why> kept',
    E.history(c2dir)[2].void === 'self-judged' && /void \(self-judged\)/.test(s3.stdout),
    s3.stdout,
  );
  const l = run('list');
  check(
    'list: void last row → baseline shown',
    /t2: 2 items \(1 blocking\) · last .*«manual».* \(void\) · baseline 1\/2 blocking 0\/1 «clean»/.test(
      l.stdout,
    ) && /noise unknown \(1 run\)/.test(l.stdout),
    l.stdout,
  );
  const s4 = run(
    'score',
    't2',
    '--judge',
    j({ matched: { A2: ['x'] } }) + ',' + j({ matched: {}, partial: { A2: ['y'] } }),
    '--label',
    'two judges',
    '--skill',
    clean,
  );
  check(
    'score: split judges → partial, split named',
    E.history(c2dir)[3].matched === 0 &&
      E.history(c2dir)[3].judgeSplit?.join() === 'A2' &&
      /judges split on A2/.test(s4.stdout),
    s4.stdout,
  );

  mkcase('t3', '- A1 [block] x.go:1 — hidden one\n');
  const cj = JSON.parse(readFileSync(path.join(evals, 't3', 'case.json'), 'utf8'));
  cj.heldout = true;
  writeFileSync(path.join(evals, 't3', 'case.json'), JSON.stringify(cj));
  const s5 = run('score', 't3', '--judge', j({ matched: {} }), '--label', 'h', '--skill', clean);
  check(
    'held-out: missed ids never printed',
    s5.status === 0 && !/A1/.test(s5.stdout) && /held-out case: counts only/.test(s5.stdout),
    s5.stdout,
  );
  check('held-out: list tags the case', /t3 \[held-out\]/.test(run('list').stdout));
}

check('usage: no command → exit 2', run().status === 2);

console.log(`\n${pass} passed, ${fails.length} failed`);
if (fails.length) {
  for (const f of fails) console.log('  - ' + f);
  process.exit(1);
}
