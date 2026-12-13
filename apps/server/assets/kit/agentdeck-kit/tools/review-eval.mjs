#!/usr/bin/env node
// Regression set for deep-review: a skill edit is measured against colleague findings on real MRs, not
// argued. A case = a frozen MR range + its ground truth (what other reviewers found, anonymised); a run =
// blind lanes → a judge matching findings to the truth → a scored row in history.jsonl keyed by the
// skill's fingerprint, so a drop is attributable to the edit that caused it.
//
//   list                                                  cases with size, last score, baseline and noise
//   prompt <case> --dir <run dir>                         clone at head + lane plan, then one blind prompt per plan lane
//   judge-prompt <case> --reports a.md,b.md [--out judge.json]   judge prompt: truth × reports → JSON
//   score <case> --judge j1.json[,j2.json] --label <text> [--dir <run dir>] [--void <why>] [--skill <dir>]
//                                                         recall, blocking recall, beyond; appends history; prints the
//                                                         gate vs the last clean row and whether a gain clears its noise
//   harvest <review.agent.md> --case <case> [--write]     review-sync "Found by others" rows → candidates.md
//   [--evals <dir>]  default <cwd>/.agent/evals/deep-review (the project's own, never committed)
//
// Case dir: case.json {id, repo, base, head, zones[], note, heldout?} · gt.md rows `- A1 [block] <where> — <what>`
// · history.jsonl · candidates.md (harvested, promoted to gt.md by hand after triage).
import {
  readFileSync,
  writeFileSync,
  appendFileSync,
  existsSync,
  readdirSync,
  mkdirSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

// The eval set is project-local working data: `.agent/` of the repo the run starts in.
const HOME = process.cwd();
// The skill under measurement is the kit's own copy, beside this tool (`<kit>/skills/deep-review`).
const SKILL = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  'skills',
  'deep-review',
);
const GT_ROW = /^- ([A-Z]\d+) (\[block\] )?(\S+) — (.+)$/;

function args(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) {
      out._.push(a);
      continue;
    }
    out[a.slice(2)] = argv[i + 1] === undefined || argv[i + 1].startsWith('--') ? true : argv[++i];
  }
  return out;
}

export function loadCase(evals, id) {
  const dir = path.join(evals, id);
  if (!existsSync(path.join(dir, 'case.json'))) throw new Error(`no case ${id} in ${evals}`);
  const meta = JSON.parse(readFileSync(path.join(dir, 'case.json'), 'utf8'));
  const gt = readFileSync(path.join(dir, 'gt.md'), 'utf8')
    .split('\n')
    .map((l) => l.match(GT_ROW))
    .filter(Boolean)
    .map((m) => ({ id: m[1], block: !!m[2], where: m[3], what: m[4] }));
  const ids = new Set();
  for (const g of gt) {
    if (ids.has(g.id)) throw new Error(`duplicate truth id ${g.id}`);
    ids.add(g.id);
  }
  if (!gt.length)
    throw new Error(`${id}/gt.md has no rows of the shape \`- A1 [block] where — what\``);
  return { dir, meta, gt };
}

export function history(dir) {
  const f = path.join(dir, 'history.jsonl');
  return existsSync(f)
    ? readFileSync(f, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l))
    : [];
}

// eval.md describes this tool, not reviewing: editing it must not split the noise groups of one skill
const skillFiles = (skillDir) => {
  const refs = path.join(skillDir, 'references');
  return [
    'SKILL.md',
    ...(existsSync(refs)
      ? readdirSync(refs)
          .sort()
          .filter((f) => f !== 'eval.md')
          .map((f) => path.join('references', f))
      : []),
  ];
};

/** The skill as it stands: SKILL.md + references, so every score names the text that produced it. */
export function fingerprint(skillDir = SKILL) {
  const h = createHash('sha256');
  for (const f of skillFiles(skillDir)) h.update(f).update(readFileSync(path.join(skillDir, f)));
  return h.digest('hex').slice(0, 10);
}

/** Truth strings a skill edit could copy: locations and ticket ids (void the run), code identifiers (warn —
 *  `useState` is in any review skill). A skill carrying them was tuned to the case: the run is a quiz. */
export function truthTokens(c) {
  const hard = new Set();
  const soft = new Set();
  for (const g of c.gt) {
    if (/:\d+$/.test(g.where)) hard.add(g.where);
    for (const t of g.what.match(/\b[A-Z][A-Z0-9]+-\d+\b/g) ?? []) hard.add(t);
    for (const w of g.what.match(/[A-Za-z_][\w.]*\w/g) ?? [])
      if (w.length >= 6 && /[a-z][A-Z]|_|\.[a-z]/.test(w)) soft.add(w);
  }
  return { hard: [...hard], soft: [...soft].filter((w) => !hard.has(w)) };
}

export function skillLeaks(c, skillDir = SKILL) {
  const text = skillFiles(skillDir)
    .map((f) => readFileSync(path.join(skillDir, f), 'utf8'))
    .join('\n');
  const { hard, soft } = truthTokens(c);
  // whole token: `guard.go:73` must not hit inside `guard.go:737`; `opts.keepDirtyValues` is still a hit
  const has = (t) =>
    new RegExp(`(^|\\W)${t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w])`).test(text);
  return { hard: hard.filter(has), soft: soft.filter(has) };
}

/** The row a new run is compared with: the last one not void (a void row is never a baseline). */
export const baseline = (rows) => rows.filter((r) => !r.void).at(-1);

/** Run-to-run spread of one skill text: clean rows with that fingerprint. Under 2 runs the noise is unknown. */
export function noise(rows, skill) {
  const same = rows.filter((r) => !r.void && r.skill === skill);
  const span = (k) =>
    same.length ? Math.max(...same.map((r) => r[k])) - Math.min(...same.map((r) => r[k])) : 0;
  return { runs: same.length, matched: span('matched'), blocking: span('blocking') };
}

/** eval.md gate: blocking recall never falls, recall falls by one item at most; a gain counts only past the
 *  base's own noise, so luck is never shipped as an improvement. */
export function gate(row, base, n) {
  if (row.void) return { ok: null, text: `void (${row.void}) — not a baseline, no gate` };
  if (!base) return { ok: null, text: 'first clean row — this is the baseline' };
  const fails = [];
  if (row.blocking < base.blocking) fails.push(`blocking ${row.blocking - base.blocking}`);
  if (row.matched < base.matched - 1) fails.push(`recall ${row.matched - base.matched} items`);
  const gain = row.matched - base.matched;
  let claim = '';
  if (gain > 0 && n.runs < 2)
    claim = ` · gain +${gain} unproven: base skill has ${n.runs} clean run, noise unknown`;
  else if (gain > 0 && gain > n.matched)
    claim = ` · gain +${gain} beyond noise ±${n.matched} (${n.runs} runs)`;
  else if (gain > 0)
    claim = ` · gain +${gain} within noise ±${n.matched} (${n.runs} runs) — not an improvement`;
  const judges =
    (row.judges ?? 1) !== (base.judges ?? 1)
      ? ` · judges ${base.judges ?? 1}→${row.judges ?? 1}, not like for like`
      : '';
  return fails.length
    ? { ok: false, text: `gate FAILED vs «${base.label}»: ${fails.join(', ')}${judges}` }
    : { ok: true, text: `gate held vs «${base.label}»${claim}${judges}` };
}

/** Several judges → an item counts as matched only when every judge matched it; the split ids are kept,
 *  so a judge's mood never shows up as recall. */
export function mergeJudges(judges) {
  if (judges.length === 1) return { judge: judges[0], split: [] };
  const hit = (j, id) => !!j.matched?.[id]?.length;
  const ids = new Set(
    judges.flatMap((j) => [...Object.keys(j.matched ?? {}), ...Object.keys(j.partial ?? {})]),
  );
  const matched = {};
  const partial = {};
  const split = [];
  for (const id of ids) {
    const by = judges.filter((j) => hit(j, id)).length;
    if (by === judges.length) matched[id] = judges.flatMap((j) => j.matched[id]);
    else if (by || judges.some((j) => j.partial?.[id]))
      partial[id] = judges.flatMap((j) => [...(j.matched?.[id] ?? []), ...(j.partial?.[id] ?? [])]);
    if (by && by < judges.length) split.push(id);
  }
  // beyond: the most cautious judge's count — a find only one judge credits is not counted twice
  const beyond = judges.map((j) => j.beyond ?? []).reduce((a, b) => (b.length < a.length ? b : a));
  return { judge: { matched, partial, beyond }, split: split.sort() };
}

const fwd = (p) => p.replace(/\\/g, '/');

/** One prompt per plan lane; the clone and plan.json exist before any lane starts (no race between lanes). */
export function lanePrompts(c, { dir, clone, planFile, lanes }) {
  const { meta } = c;
  return lanes.map((id, k) =>
    [
      `Blind evaluation lane ${id} (${k + 1} of ${lanes.length}): review a merge-request range with the deep-review skill exactly as written. [no-subagents]`,
      `[return-format] deliverable ${fwd(dir)}/lane-${id}.md in the skill's report shape (Ledger line included); return ≤10 English lines: findings by severity, ledger N/M, the path.`,
      '',
      `Range: base ${meta.base}, head ${meta.head}, paths ${meta.zones.join(',')}.`,
      `Tree: ${fwd(clone)} — a scratch clone at head, prepared; read and run there only.`,
      `Plan: ${fwd(planFile)} — you are lane ${id}: your chunks, your artifacts, every round, until \`node <kit>/tools/review-plan.mjs check --plan ${fwd(planFile)} ${fwd(dir)}/lane-${id}.md\` reports your chunks covered.`,
      'Run the skill end to end at the tier it computes: sweeps, live proof where its rules call for it. Backend and DB stay read-only; no GitLab, Jira or network writes.',
      `Blind: the findings must come from the code. Out of bounds: ${fwd(path.join(HOME, '.agent', 'evals'))}/**, ${fwd(path.join(HOME, '.agent', 'tmp'))}/r*-gt/**, any .agent/reviews/ file, MR discussions, review-sync output, the tracker ticket's comments.`,
    ].join('\n'),
  );
}

/** Clone at head + lane plan, via the sibling tools, so every lane starts from the same prepared state. */
export function prepare(c, dir, { tools = path.dirname(fileURLToPath(import.meta.url)) } = {}) {
  const clone = path.join(dir, 'clone');
  if (!existsSync(clone)) {
    const r = spawnSync(
      process.execPath,
      [
        path.join(tools, 'review-harness.mjs'),
        'clone',
        '--repo',
        c.meta.repo,
        '--sha',
        c.meta.head,
        '--to',
        clone,
      ],
      { encoding: 'utf8' },
    );
    if (r.status) throw new Error(`clone: ${r.stderr.trim()}`);
  }
  const planDir = path.join(dir, 'plan');
  const p = spawnSync(
    process.execPath,
    [
      path.join(tools, 'review-plan.mjs'),
      'plan',
      '--repo',
      clone,
      '--base',
      c.meta.base,
      '--head',
      c.meta.head,
      '--paths',
      c.meta.zones.join(','),
      '--out',
      planDir,
    ],
    { encoding: 'utf8' },
  );
  if (p.status) throw new Error(`plan: ${p.stderr.trim()}`);
  const plan = JSON.parse(readFileSync(path.join(planDir, 'plan.json'), 'utf8'));
  return {
    clone,
    planFile: path.join(planDir, 'plan.json'),
    lanes: plan.lanes.map((l) => l.id),
    summary: p.stdout.trim(),
  };
}

export function judgePrompt(c, reports) {
  const truth = c.gt
    .map((g) => `${g.id}${g.block ? ' [block]' : ''} ${g.where} — ${g.what}`)
    .join('\n');
  return [
    `Judge a blind review run against ground truth for case ${c.meta.id}. [no-subagents]`,
    '[return-format] deliverable: the JSON below written to the path you are given; return ≤10 English lines: matched / partial / beyond counts.',
    '',
    `Reports: ${reports.join(', ')}`,
    'Finding ref = `<report file name>#<finding id>` (the id the report prints, e.g. lane-1.md#F7).',
    '',
    'Match rules:',
    '- matched: the finding states the SAME defect — same mechanism, and the same location or the same consequence. Several findings may match one item.',
    '- partial: right location or symptom, wrong or missing mechanism. Never counted as matched.',
    '- beyond: a finding matching no item that a reviewer would still act on; give its severity mark and one line. Duplicates across lanes count once.',
    '- Unsure → not matched. Judge from the report text only; do not open the code to rescue a vague finding.',
    '',
    'Output JSON:',
    '{"matched": {"A1": ["lane-1.md#F3"]}, "partial": {"B6": ["lane-2.md#F9"]}, "beyond": [{"ref": "lane-2.md#F4", "sev": "🟡", "what": "…"}], "notes": "…"}',
    '',
    'Ground truth:',
    truth,
  ].join('\n');
}

export function score(c, judge, label, skill = fingerprint()) {
  const ids = new Set(c.gt.map((g) => g.id));
  const unknown = [...Object.keys(judge.matched ?? {}), ...Object.keys(judge.partial ?? {})].filter(
    (id) => !ids.has(id),
  );
  if (unknown.length) throw new Error(`judge names ids not in the truth: ${unknown.join(', ')}`);
  const matched = Object.entries(judge.matched ?? {})
    .filter(([, refs]) => refs?.length)
    .map(([id]) => id);
  const blockIds = c.gt.filter((g) => g.block).map((g) => g.id);
  const partial = Object.keys(judge.partial ?? {}).filter((id) => !matched.includes(id));
  const row = {
    date: new Date().toISOString().slice(0, 10),
    label,
    skill,
    matched: matched.length,
    total: c.gt.length,
    recall: +(matched.length / c.gt.length).toFixed(3),
    blocking: matched.filter((id) => blockIds.includes(id)).length,
    blockingTotal: blockIds.length,
    partial: partial.length,
    beyond: (judge.beyond ?? []).length,
    missedBlocking: blockIds.filter((id) => !matched.includes(id)),
  };
  return row;
}

/** review-sync "Found by others" rows → anonymised truth candidates; rows a human marked "not a miss" stay out. */
export function harvest(text) {
  const lines = text.split('\n');
  const at = lines.findIndex((l) => /^##\s+Found by others\s*$/.test(l));
  if (at < 0) return [];
  const out = [];
  for (let i = at + 1; i < lines.length; i++) {
    const l = lines[i];
    if (/^#{1,3}\s/.test(l)) break; // "### General comments" — no position, not a miss
    const m = l.match(/^[-*] @[\w.-]+ · `([^`]+)` · (open|closed) · "(.*)" — \S*#note_(\d+)/);
    if (!m) continue;
    const notes = [];
    for (let j = i + 1; j < lines.length && /^\s+\S/.test(lines[j]); j++)
      notes.push(lines[j].trim());
    if (notes.some((n) => /not a miss/i.test(n))) continue;
    out.push({
      // no reviewer tag at all: a hash of a handful of colleague names is a name
      where: m[1],
      what: m[3].replace(/@[\w.-]+/g, '@…'),
      note: m[4],
      cls: notes.map((n) => n.replace(/@[\w.-]+/g, '@…')).join(' / '),
    });
  }
  return out;
}

const fmtRow = (r) =>
  `${r.matched}/${r.total} blocking ${r.blocking}/${r.blockingTotal} «${r.label}» ${r.date}`;

function listCases(evals) {
  if (!existsSync(evals)) {
    console.log(`no cases in ${evals}`);
    return 0;
  }
  for (const id of readdirSync(evals).filter((d) => existsSync(path.join(evals, d, 'case.json')))) {
    let c;
    try {
      c = loadCase(evals, id);
    } catch (e) {
      console.log(`${id}: invalid — ${e.message}`);
      continue;
    }
    const rows = history(c.dir);
    const last = rows.at(-1);
    const base = baseline(rows);
    const n = base ? noise(rows, base.skill) : null;
    const tag = c.meta.heldout ? ' [held-out]' : '';
    const blocking = c.gt.filter((g) => g.block).length;
    const lastText = last ? fmtRow(last) : 'never run';
    const voidText = last?.void ? ` (void) · baseline ${base ? fmtRow(base) : 'none'}` : '';
    let noiseText = '';
    if (n)
      noiseText = ` · noise ${n.runs < 2 ? 'unknown (1 run)' : `±${n.matched} (${n.runs} runs)`}`;
    console.log(
      `${id}${tag}: ${c.gt.length} items (${blocking} blocking) · last ${lastText}${voidText}${noiseText}`,
    );
  }
  return 0;
}

function scoreCase(id, c, o) {
  if (!o.judge || !o.label) throw new Error('missing --judge <file>[,<file2>] or --label <text>');
  const rows = history(c.dir);
  const prev = baseline(rows);
  const judges = String(o.judge)
    .split(',')
    .map((f) => JSON.parse(readFileSync(f, 'utf8')));
  const { judge, split } = mergeJudges(judges);
  const skillDir = o.skill ? path.resolve(o.skill) : SKILL;
  const row = score(c, judge, String(o.label), fingerprint(skillDir));
  row.judges = judges.length;
  if (split.length) row.judgeSplit = split;
  if (o.dir) {
    const plan = path.join(path.resolve(o.dir), 'plan', 'plan.json');
    if (existsSync(plan)) row.lanes = JSON.parse(readFileSync(plan, 'utf8')).lanes.length;
  }
  const leaks = skillLeaks(c, skillDir);
  if (leaks.soft.length) row.leakWarn = leaks.soft;
  let marked = '';
  if (o.void) marked = o.void === true ? 'marked void' : String(o.void);
  const leaked = leaks.hard.length ? `skill text carries truth: ${leaks.hard.join(', ')}` : '';
  const voids = [marked, leaked].filter(Boolean);
  if (voids.length) row.void = voids.join('; ');
  appendFileSync(path.join(c.dir, 'history.jsonl'), JSON.stringify(row) + '\n');
  const d = (k) => (prev ? ` (${row[k] - prev[k] >= 0 ? '+' : ''}${row[k] - prev[k]})` : '');
  // a held-out case prints counts only: its missed ids would teach the skill edit the answers
  const missed =
    !c.meta.heldout && row.missedBlocking.length
      ? ` · missed blocking ${row.missedBlocking.join(' ')}`
      : '';
  console.log(
    `${id} «${row.label}» skill ${row.skill}: ${row.matched}/${row.total}${d('matched')} · blocking ${row.blocking}/${row.blockingTotal}${d('blocking')} · partial ${row.partial} · beyond ${row.beyond}${missed}${prev ? ` · vs «${prev.label}» skill ${prev.skill}` : ''}`,
  );
  console.log(gate(row, prev, noise(rows, prev?.skill)).text);
  if (split.length)
    console.log(
      `judges split on ${c.meta.heldout ? split.length + ' items' : split.join(' ')} — counted as partial, not matched`,
    );
  if (leaks.soft.length)
    console.log(
      `warn: skill text names truth identifiers ${leaks.soft.join(', ')} — tuned to this case, or generic? check before trusting the gain`,
    );
  if (c.meta.heldout)
    console.log(
      'held-out case: counts only; do not open gt.md or the judge file while the skill is being edited',
    );
  return 0;
}

function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  const o = args(rest);
  const evals = path.resolve(o.evals ?? path.join(HOME, '.agent', 'evals', 'deep-review'));
  if (cmd === 'list') return listCases(evals);
  const id = cmd === 'harvest' ? o.case : o._[0];
  if (!id) {
    console.error(
      'usage: review-eval.mjs list | prompt <case> --dir D | judge-prompt <case> --reports a,b | score <case> --judge f[,f2] --label L [--dir D] [--void why] [--skill dir] | harvest <report> --case C [--write]',
    );
    return 2;
  }
  const c = loadCase(evals, id);
  if (cmd === 'prompt') {
    if (!o.dir) throw new Error('missing --dir (run directory for clone, plan and lane reports)');
    const dir = path.resolve(o.dir);
    mkdirSync(dir, { recursive: true });
    const prep = prepare(c, dir);
    console.log(prep.summary);
    lanePrompts(c, { dir, ...prep }).forEach((p, k) => {
      const f = path.join(dir, `prompt-lane-${prep.lanes[k]}.txt`);
      writeFileSync(f, p);
      console.log(f);
    });
    return 0;
  }
  if (cmd === 'judge-prompt') {
    if (!o.reports) throw new Error('missing --reports a.md,b.md');
    const p = judgePrompt(c, String(o.reports).split(','));
    if (o.out) {
      writeFileSync(o.out, p);
      console.log(o.out);
    } else console.log(p);
    return 0;
  }
  if (cmd === 'score') return scoreCase(id, c, o);
  if (cmd === 'harvest') {
    const report = o._[0];
    if (!report) throw new Error('missing <review.agent.md>');
    const rows = harvest(readFileSync(report, 'utf8'));
    const file = path.join(c.dir, 'candidates.md');
    const have = existsSync(file) ? readFileSync(file, 'utf8') : '';
    const fresh = rows.filter((r) => !have.includes(`note_${r.note}`));
    const text = fresh.map(
      (r) => `- ? ${r.where} — ${r.what} (note_${r.note})${r.cls ? ` · triage: ${r.cls}` : ''}`,
    );
    if (o.write && text.length)
      appendFileSync(
        file,
        (have
          ? ''
          : `# ${id} — truth candidates from review-sync; triage, then promote to gt.md as \`- <ID> [block] where — what\`\n\n`) +
          text.join('\n') +
          '\n',
      );
    console.log(`${rows.length} rows, ${fresh.length} new${o.write ? ` → ${file}` : ''}`);
    if (!o.write) for (const t of text) console.log(t);
    return 0;
  }
  console.error(`unknown command ${cmd}`);
  return 2;
}

if (process.argv[1]?.endsWith('review-eval.mjs')) {
  try {
    process.exitCode = main();
  } catch (e) {
    console.error(`review-eval: ${e.message}`);
    process.exitCode = 2;
  }
}
