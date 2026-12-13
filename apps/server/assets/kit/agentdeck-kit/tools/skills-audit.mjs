#!/usr/bin/env node
// Quality audit across ALL skills, not one at a time. Everything here is decidable without a
// model: frontmatter validity, trigger quality of the description, size, language, broken
// references, and descriptions that overlap enough that the model will pick the wrong skill.
//
//   node <kit>/tools/skills-audit.mjs [--dir <skills dir>] [--json] [--quiet] [--usage] [--days N]
//
// Default dir = the kit's own skills; `--dir` (or env SKILLS_AUDIT_DIR) aims it at a project's
// `.claude/skills` or a fixture tree. Skill names may carry the kit's plugin prefix
// (`agentdeck-kit:<name>`) wherever they are named: in the skill map and in transcripts.
//
// --usage scans session AND subagent transcripts (<CLI config dir>/projects/**/*.jsonl, mtime within
// --days, default 45) for Skill tool calls and user-typed /commands per skill. Evidence is heuristic
// (misses renamed skills' history, skips giant transcripts) — it suggests retirement candidates, never
// deletes.
//
// Exit 1 on hard problems (a skill that cannot load, or two skills that collide).
import { readdirSync, readFileSync, existsSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';

const argv = process.argv.slice(2);
const flags = new Set(argv.filter((a) => a.startsWith('--')));
const valueOf = (flag) => {
  const i = argv.indexOf(flag);
  return i >= 0 ? argv[i + 1] : undefined;
};
// SKILLS_AUDIT_DIR aims the scan at a fixture tree; without it the size rules could only be tested by
// editing the real corpus.
const DIR = resolve(
  valueOf('--dir') ||
    process.env.SKILLS_AUDIT_DIR ||
    join(dirname(fileURLToPath(import.meta.url)), '..', 'skills'),
);
const DAYS = Math.max(1, Number(valueOf('--days')) || 45);

const SKILL_CAP = 8 * 1024; // core file; detail belongs in references/
// 20 KB: detailed canon skills lost meaning when cut to silence the audit. The room is for detail
// that changes behaviour — intros, restated defaults and incident narration still fail skill-authoring §6.
const MAP_CAP = 20 * 1024; // a body that is a phase index over ≥3 disclosed references, not prose
const REF_CAP = 20 * 1024;
const DESC_CAP = 160; // skill-authoring §2 — keep this number and the skill's text identical
const HEADROOM = 80; // one typical line: under this, the next edit breaks the cap, so warn first
const ROUTER = 'skill-map'; // the router: named here because its own budget depends on it (see cap below)
const PREFIX = 'agentdeck-kit:';
const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const hard = [];
const warn = [];
const skills = [];

let entries = [];
try {
  entries = readdirSync(DIR).sort();
} catch {
  hard.push(`${DIR}: not a readable skills directory`);
}

for (const name of entries) {
  const dir = join(DIR, name);
  let st;
  try {
    st = statSync(dir);
  } catch {
    continue;
  }
  if (!st.isDirectory()) continue;
  const file = join(dir, 'SKILL.md');
  if (!existsSync(file)) {
    hard.push(`${name}: no SKILL.md — the skill will not load`);
    continue;
  }
  const body = readFileSync(file, 'utf8');
  const size = Buffer.byteLength(body);

  // --- frontmatter ---
  const fm = body.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!fm) {
    hard.push(`${name}: no frontmatter — the skill will not register`);
    continue;
  }
  const fmName = fm[1].match(/^name:\s*(.+)$/m)?.[1]?.trim();
  const desc =
    fm[1]
      .match(/^description:\s*(.+)$/m)?.[1]
      ?.trim()
      .replace(/^["']|["']$/g, '') ?? '';
  if (!fmName) hard.push(`${name}: no name field`);
  else if (fmName !== name) hard.push(`${name}: name "${fmName}" differs from the folder`);
  if (!desc) hard.push(`${name}: no description — the model cannot tell when to take it`);

  // Invocation axis (skill-authoring §1). A user-invoked skill's description never reaches the model —
  // it is a human-facing one-liner in the slash-command picker, so trigger checks don't apply and a
  // SHORT description is the goal, not a defect.
  const userInvoked = /^disable-model-invocation:\s*true\s*$/m.test(fm[1]);

  // --- description quality: it is the ONLY thing the model sees when choosing ---
  if (desc && !userInvoked) {
    if (desc.length < 60)
      warn.push(`${name}: description ${desc.length} chars — too short to carry a trigger`);
    // Budget from skill-authoring §2. Every model-invoked description is re-billed on every turn of
    // every session, so 30 of them are a permanent context tax.
    if (desc.length > DESC_CAP)
      warn.push(
        `${name}: description ${desc.length} chars (>${DESC_CAP}) — modes and rules go into the body, the description holds triggers only`,
      );
    if (
      !/\b(use (when|after|before|on|for|during|if)|используй|on explicit|when the user|при |когда )/i.test(
        desc,
      )
    )
      warn.push(`${name}: description names no launch CONDITION ("Use when …")`);
    if (!/[.!]$/.test(desc)) warn.push(`${name}: description lacks a closing period`);
  }

  // --- references: mentioned but missing, or present but never mentioned ---
  const refDir = join(dir, 'references');
  const refFiles = existsSync(refDir) ? readdirSync(refDir).filter((f) => f.endsWith('.md')) : [];
  // Every doc the model may load: SKILL.md plus each disclosed reference. Content checks run over all
  // of them — a SKILL.md once passed while 9 of its references were mostly Russian and 3 carried
  // [[links]] that resolve only inside one project's memory.
  const docs = [
    ['SKILL.md', body],
    ...refFiles.map((f) => [`references/${f}`, readFileSync(join(refDir, f), 'utf8')]),
  ];

  // --- language: skills are agent docs, English (quoted user phrases are fine) ---
  // Measured on the instructions only: a fenced block is literal output and «…» quotes the user's
  // own trigger words.
  for (const [where, txt] of docs) {
    const prose = txt.replace(/```[\s\S]*?```/g, ' ').replace(/«[^»\n]*»/g, ' ');
    const cyr = (prose.match(/[А-Яа-яЁё]/g) ?? []).length;
    const lat = (prose.match(/[A-Za-z]/g) ?? []).length;
    const share = cyr + lat ? cyr / (cyr + lat) : 0;
    if (share > 0.3 && !txt.includes('<!-- lang:ru -->'))
      warn.push(
        `${name}: ${where} is in Russian (${Math.round(share * 100)}%) — an agent doc, must be English`,
      );
  }

  // --- a disclosed doc left at the skill root ---
  // Everything below is scoped to references/, so a .md beside SKILL.md is outside every check: it is
  // not counted toward the 3-file disclosure threshold, not size-capped, not scanned for dead links,
  // and a pointer to it can rot unnoticed.
  for (const f of readdirSync(dir)) {
    if (f.endsWith('.md') && f !== 'SKILL.md')
      warn.push(
        `${name}: ${f} sits beside SKILL.md — move it into references/, else the file is outside every check`,
      );
  }

  // --- size ---
  // A skill that has genuinely disclosed its detail earns a larger budget: its body is then a phase
  // index over references/, and shredding the index costs more than the bytes save. Under 3 disclosed
  // files the detail is still inline and the base cap holds.
  //
  // doc-hygiene is the single named exemption: it is the skill that DEFINES the budgets, so its body
  // carries the numeric tables every other doc is measured against. Splitting them into references/
  // would put the authority one hop away from the rule that cites it. Mirrored in skill-authoring §7;
  // if that pairing ever stops being true, delete the exemption rather than widening the cap.
  //
  // skill-map is the second named exemption for the same shape of reason: it is the ROUTER, so its
  // length tracks the number of skills, not prose bloat. An index may not be shorter than what it
  // indexes, so it gets the index budget instead of a permanent wall.
  const cap = refFiles.length >= 3 || name === ROUTER ? MAP_CAP : SKILL_CAP;
  if (size > cap && name !== 'doc-hygiene')
    warn.push(
      `${name}: SKILL.md ${Math.round(size / 1024)} KB (>${cap / 1024}) — detail goes into references/`,
    );
  // A budget with no early warning is a tripwire: it fires at the moment of an edit, and the reflex is
  // then to cut meaning to make the number fit. Under one line of headroom, say so BEFORE that edit.
  else if (name !== 'doc-hygiene' && cap - size < HEADROOM)
    warn.push(
      `${name}: SKILL.md ${cap - size} B left under the ${cap / 1024} KB cap — the next edit breaks it, move detail into references/ first`,
    );

  // Unqualified `references/x.md` means this skill's own folder; `other-skill/references/x.md`
  // is a deliberate cross-reference and is checked against that skill instead.
  for (const m of body.matchAll(/(?:^|[\s(`«"'])references\/([\w.-]+\.md)/g)) {
    if (!refFiles.includes(m[1]))
      hard.push(`${name}: names references/${m[1]}, the file does not exist`);
  }
  for (const m of body.matchAll(/([\w-]+)\/references\/([\w.-]+\.md)/g)) {
    if (!existsSync(join(DIR, m[1], 'references', m[2])))
      hard.push(`${name}: names ${m[1]}/references/${m[2]}, the file does not exist`);
  }
  for (const f of refFiles) {
    // Alive = named by SKILL.md, or reached from a sibling reference (an index page such as a profile
    // table links its pages by bare file name).
    const sibling = new RegExp(`(?:^|[^\\w.-])${escape(f)}(?![\\w-])`);
    const reached =
      body.includes(`references/${f}`) ||
      docs.some(
        ([where, txt]) => where !== `references/${f}` && where !== 'SKILL.md' && sibling.test(txt),
      );
    if (!reached) warn.push(`${name}: references/${f} is named by nothing — a dead file`);
    const rs = statSync(join(refDir, f)).size;
    if (rs > REF_CAP)
      warn.push(`${name}: references/${f} ${Math.round(rs / 1024)} KB (>${REF_CAP / 1024})`);
    else if (REF_CAP - rs < HEADROOM)
      warn.push(
        `${name}: references/${f} ${REF_CAP - rs} B left under the ${REF_CAP / 1024} KB cap — the next edit breaks it`,
      );
  }

  // --- wiki-links to other skills (inside backticks it is an example, not a link) ---
  // A [[link]] may also point at a project-memory entry — legitimate, and not a skill. Only flag
  // it when nothing on that line says so.
  for (const [where, txt] of docs) {
    const prose = txt.replace(/```[\s\S]*?```/g, ' ').replace(/`[^`]*`/g, ' ');
    const at = where === 'SKILL.md' ? '' : `${where} `;
    for (const line of prose.split('\n')) {
      if (/memory|память|заметк/i.test(line)) continue;
      for (const m of line.matchAll(/\[\[([\w-]+)\]\]/g)) {
        if (!existsSync(join(DIR, m[1])))
          warn.push(
            `${name}: ${at}[[${m[1]}]] — neither such a skill nor a note that it is a memory entry`,
          );
      }
    }
  }

  skills.push({ name, desc, size, userInvoked });
}

// --- the router must name every skill (skill-authoring §7: update the map in the same pass) ---
// A skill missing from the map is as good as absent whenever the model consults the router, and the
// omission is invisible until someone goes looking. The kit map writes `agentdeck-kit:<name>`.
if (entries.length) {
  try {
    const map = readFileSync(join(DIR, ROUTER, 'SKILL.md'), 'utf8');
    for (const s of skills) {
      const named = new RegExp(`\`(?:${escape(PREFIX)})?${escape(s.name)}\``).test(map);
      if (s.name !== ROUTER && !named)
        warn.push(`${s.name}: not named in ${ROUTER} — the map lies about the skill set`);
    }
  } catch {
    hard.push(`${ROUTER}: SKILL.md unreadable — the router is unavailable`);
  }
}

// --- overlap: two skills the model cannot tell apart will be picked at random ---
const stop = new Set(
  'use when the a an and or for of to in on with without any all this that is are be by from as it its into при для когда если это все него них use используй'.split(
    /\s+/,
  ),
);
const words = (s) =>
  new Set(
    s
      .toLowerCase()
      .replace(/[^\wа-яё]+/gi, ' ')
      .split(/\s+/)
      .filter((w) => w.length > 3 && !stop.has(w)),
  );
for (let i = 0; i < skills.length; i++) {
  for (let j = i + 1; j < skills.length; j++) {
    const a = words(skills[i].desc);
    const b = words(skills[j].desc);
    if (!a.size || !b.size) continue;
    const inter = [...a].filter((w) => b.has(w)).length;
    const jac = inter / (a.size + b.size - inter);
    if (jac <= 0.3) continue;
    // An explicit cross-pointer ("E2E → playwright-e2e-tests") is the author having already solved
    // the ambiguity: similar wording, unambiguous choice. Only overlap WITHOUT one is a defect.
    const crossed =
      skills[i].desc.toLowerCase().includes(skills[j].name) ||
      skills[j].desc.toLowerCase().includes(skills[i].name);
    const pair = `${skills[i].name} ↔ ${skills[j].name} (${Math.round(jac * 100)}%)`;
    if (crossed) continue;
    if (jac > 0.42)
      hard.push(
        `overlapping descriptions: ${pair} — the model will pick at random; add a mutual "else → the other skill" pointer`,
      );
    else warn.push(`similar descriptions: ${pair} — add a distinction`);
  }
}

// --- permanent context tax: every model-invoked description is re-billed each turn of each session ---
const taxBytes = skills.reduce((n, s) => n + (s.userInvoked ? 0 : Buffer.byteLength(s.desc)), 0);
const taxLine = `description tax: ${skills.filter((s) => !s.userInvoked).length} model-invoked, ~${Math.ceil(taxBytes / 4)} tokens every turn`;

// --- usage evidence (--usage): Skill tool calls + user-typed /commands in recent transcripts ---
// Heuristic by design: a skill can be live yet unused this window (seasonal), and prefixed skills
// ("<plugin>:<skill>", "<dir>:<skill>") count toward their base name. Suggests; a human retires.
let usage = null;
if (flags.has('--usage')) {
  // SKILLS_AUDIT_PROJECTS aims the scan at a fixture tree.
  const root =
    process.env.SKILLS_AUDIT_PROJECTS ||
    join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'projects');
  const cutoff = Date.now() - DAYS * 864e5;
  const counts = Object.fromEntries(skills.map((s) => [s.name, 0]));
  const bump = (skill) => {
    const base = skill.split(':').pop();
    if (base in counts) counts[base]++;
  };
  let since = Date.now();
  let files = 0;
  let skipped = 0;
  let dirs;
  try {
    dirs = readdirSync(root);
  } catch {
    dirs = [];
  }
  for (const d of dirs) {
    const pd = join(root, d);
    let names;
    try {
      names = readdirSync(pd).filter((f) => f.endsWith('.jsonl'));
    } catch {
      continue;
    }
    // A subagent keeps its own log at <session>/subagents/*.jsonl, and a skill invoked only there
    // (review lanes, diagram workers) would read as never used.
    for (const sess of readdirSync(pd, { withFileTypes: true })) {
      if (!sess.isDirectory()) continue;
      try {
        for (const f of readdirSync(join(pd, sess.name, 'subagents')))
          if (f.endsWith('.jsonl')) names.push(join(sess.name, 'subagents', f));
      } catch {
        /* a session without subagents */
      }
    }
    for (const f of names) {
      const p = join(pd, f);
      let st;
      try {
        st = statSync(p);
      } catch {
        continue;
      }
      if (st.mtimeMs < cutoff) continue;
      if (st.size > 64 * 1024 * 1024) {
        skipped++;
        continue;
      }
      let txt;
      try {
        txt = readFileSync(p, 'utf8');
      } catch {
        continue;
      }
      files++;
      since = Math.min(since, st.birthtimeMs || st.mtimeMs);
      for (const m of txt.matchAll(/"name":"Skill","input":\{"skill":"([\w:.-]+)"/g)) bump(m[1]);
      for (const m of txt.matchAll(/<command-name>\/([\w:-]+)/g)) bump(m[1]);
    }
  }
  const coverageDays = Math.min(DAYS, Math.floor((Date.now() - since) / 864e5));
  const dead = skills
    .map((s) => s.name)
    .filter((n) => !counts[n])
    .sort();
  const used = Object.entries(counts)
    .filter(([, c]) => c > 0)
    .sort((a, b) => b[1] - a[1]);
  usage = {
    days: DAYS,
    coverageDays,
    provisional: coverageDays < DAYS * 0.8,
    transcripts: files,
    skippedOver64MB: skipped,
    dead,
    used: Object.fromEntries(used),
  };
}

if (flags.has('--json')) {
  console.log(
    JSON.stringify({ dir: DIR, skills: skills.length, tax: taxLine, hard, warn, usage }, null, 2),
  );
} else if (!flags.has('--quiet')) {
  console.log(`skills-audit: ${skills.length} skills in ${DIR} — ${taxLine}\n`);
  if (hard.length)
    console.log(`VIOLATIONS (${hard.length}):\n` + hard.map((s) => '  ' + s).join('\n') + '\n');
  if (warn.length)
    console.log(`REMARKS (${warn.length}):\n` + warn.map((s) => '  ' + s).join('\n') + '\n');
  if (!hard.length && !warn.length)
    console.log('clean: frontmatter, triggers, sizes, language, references, overlaps — no remarks');
  if (usage) {
    console.log(
      `USAGE over ${usage.days} days, data covers ${usage.coverageDays} days ` +
        `(${usage.transcripts} transcripts, skipped >64MB: ${usage.skippedOver64MB}):`,
    );
    console.log(
      '  called: ' +
        (Object.entries(usage.used)
          .map(([n, c]) => `${n}×${c}`)
          .join(', ') || 'nothing'),
    );
    // Transcripts live `cleanupPeriodDays`; until they cover the window, "never called" is a week of
    // silence, not a verdict — so the list is labelled as such instead of recommending.
    const head = usage.provisional
      ? `  not called in ${usage.coverageDays} days — PROVISIONAL, the window is not filled yet, too early to retire:`
      : `  never called — retirement candidates (a human decides):`;
    console.log(
      usage.dead.length
        ? `${head}\n` + usage.dead.map((s) => '    ' + s).join('\n')
        : '  none dead — every skill was called at least once',
    );
  }
}
process.exit(hard.length ? 1 : 0);
