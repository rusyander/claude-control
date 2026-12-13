// Module of the prompt dispatcher. Contract: (input, prompt) → string | null. Runs on EVERY prompt,
// synthetic ones included (items.mjs PROMPT_ON_SYNTHETIC): a background agent's result arrives as a
// task notification, and that is the moment the parent needs to know which model actually produced it.
//
// Why: the newest Claude models run safety classifiers (mostly cybersecurity, biology); in Claude Code a
// flagged request re-runs on an older model — cybersecurity and biology route to different older models —
// and only the transcript names which one. Seen live: a cold security-review lane answered 14 of 58
// turns on claude-opus-4-8 — "a reviewer is never weaker than the author" broke silently and the review
// was relayed as the stronger model's work.
//
// Signal: an assistant turn whose model ranks BELOW the transcript's reference model. Rank = family
// (haiku < sonnet < opus < fable/mythos), then version. Reference: a subagent's model is fixed, so the
// strongest model in its transcript (catches a fallback on the very first turn; a subagent spawned on a
// cheaper model on purpose never flags — its own strongest turn is the reference); the main session may
// switch /model on purpose, so its first model (an upgrade never flags). Files are read incrementally —
// a byte offset per transcript in a state file, each byte parsed once; turns deduped by message id (one
// API message spans several JSONL lines). One line per transcript, said once. A transcript of another
// CLI carries no Claude model name, so it stays silent.
// Kill switch AGENTDECK_MODEL_FALLBACK=0 (or CLAUDE_MODEL_FALLBACK=0). State: <kit state>/model-fallback.
import {
  closeSync,
  fstatSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { stateDir } from '../kit-paths.mjs';

const FAMILY = { haiku: 1, sonnet: 2, opus: 3, fable: 4, mythos: 4 };
const CHUNK_MAX = 64 << 20; // a burst bigger than this continues on the next prompt instead of stalling this one
// A big transcript that existed BEFORE this session's state did (kit installed mid-session; live
// sessions reach 400 MB main + 1.5 GB of subagents): read only its tail — a full replay cost 8 s on the
// first prompt plus ~1 s on each of the next 25. A file born after watching began is read whole: a
// background lane writes well past 8 MB before its notification, and its early turns count (a tail-only
// read missed one of three real fallbacks in the replay). Env override for tests.
const FIRST_MAX = Number(process.env.MODEL_FALLBACK_FIRST_MAX) || 8 << 20;
const FIRST_TAIL = Math.floor(FIRST_MAX / 2);

/** [family rank, major, minor] or null for anything unparseable (`<synthetic>`, unknown names). */
export function modelRank(model) {
  const s = String(model ?? '');
  let m = s.match(/^claude-(haiku|sonnet|opus|fable|mythos)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?$/);
  if (m) return [FAMILY[m[1]], +m[2], +(m[3] ?? 0)];
  m = s.match(/^claude-(\d+)(?:-(\d+))?-(haiku|sonnet|opus)\b/);
  return m ? [FAMILY[m[3]], +m[1], +(m[2] ?? 0)] : null;
}

const below = (a, b) => {
  const ra = modelRank(a);
  const rb = modelRank(b);
  if (!ra || !rb) return false;
  for (let i = 0; i < 3; i++) if (ra[i] !== rb[i]) return ra[i] < rb[i];
  return false;
};

function stateFile(input) {
  const session = String(input?.session_id ?? '').replace(/[^a-zA-Z0-9-]/g, '');
  if (!session) return null;
  const dir = stateDir('model-fallback');
  return dir ? join(dir, `${session}.json`) : null;
}

const readJson = (p, fallback) => {
  try {
    return JSON.parse(readFileSync(p, 'utf8'));
  } catch {
    return fallback;
  }
};

/**
 * {model, id} of an assistant turn, or null. Claude Code writes `"message":{"model":…,"id":…,…,
 * "role":"assistant","content":[…` — the header sits before `"content":`, so only that prefix is read
 * (a model name inside a tool_use input lies after it and never counts); full JSON.parse only when the
 * header is not where expected. Parsing every line in full was the bulk of the cost on big transcripts.
 */
function assistantTurn(line) {
  const head = line.slice(0, 800);
  const ci = head.indexOf('"content":');
  const pre = ci >= 0 ? head.slice(0, ci) : '';
  if (pre && !pre.includes('"role":"assistant"')) return null;
  const model = pre.match(/"model":"([^"]+)"/)?.[1];
  if (model)
    return modelRank(model) ? { model, id: pre.match(/"id":"([^"]+)"/)?.[1] ?? null } : null;
  if (!line.includes('"assistant"')) return null;
  try {
    const rec = JSON.parse(line);
    const msg = rec?.message;
    return msg?.role === 'assistant' && modelRank(msg.model)
      ? { model: msg.model, id: msg.id ?? rec.uuid ?? null }
      : null;
  } catch {
    return null;
  }
}

/** Reads the bytes after st.off up to the last complete line; folds assistant turns into st. */
function scan(file, st, isSub, since) {
  let fd;
  try {
    fd = openSync(file, 'r');
    const stat = fstatSync(fd);
    const size = stat.size;
    let partial = false;
    if (st.off === 0 && size > FIRST_MAX && (stat.birthtimeMs || stat.ctimeMs) < since) {
      st.off = size - FIRST_TAIL;
      partial = true; // landed mid-line: drop up to the first newline
    }
    if (size <= st.off) return;
    const len = Math.min(size - st.off, CHUNK_MAX);
    const buf = Buffer.alloc(len);
    readSync(fd, buf, 0, len, st.off);
    const end = buf.lastIndexOf(0x0a);
    if (end < 0) return;
    st.off += end + 1;
    const start = partial ? buf.indexOf(0x0a) + 1 : 0;
    for (const line of buf.subarray(start, end).toString('utf8').split('\n')) {
      const turn = assistantTurn(line);
      if (!turn) continue;
      if (turn.id && turn.id === st.lastId) continue;
      st.lastId = turn.id;
      st.counts[turn.model] = (st.counts[turn.model] ?? 0) + 1;
      if (!st.ref || (isSub && below(st.ref, turn.model))) st.ref = turn.model;
    }
  } catch {
    /* unreadable transcript: nothing to say */
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function verdict(st) {
  const weak = Object.entries(st.counts).filter(([m]) => below(m, st.ref));
  if (!weak.length) return null;
  const total = Object.values(st.counts).reduce((a, b) => a + b, 0);
  const n = weak.reduce((a, [, c]) => a + c, 0);
  return { n, total, models: weak.map(([m]) => m).join(', ') };
}

export default function modelFallbackHint(input) {
  if (process.env.AGENTDECK_MODEL_FALLBACK === '0' || process.env.CLAUDE_MODEL_FALLBACK === '0')
    return null;
  const main = String(input?.transcript_path ?? '');
  const sf = stateFile(input);
  if (!main || !sf || /[\\/]subagents[\\/]/.test(main)) return null;
  const state = readJson(sf, {});
  state.__since ??= Date.now(); // watching began: files born before it are history (tail only)
  const files = [{ key: 'main', file: main, isSub: false }];
  const subDir = join(main.replace(/\.jsonl$/i, ''), 'subagents');
  try {
    for (const f of readdirSync(subDir))
      if (/^agent-.+\.jsonl$/.test(f)) files.push({ key: f, file: join(subDir, f), isSub: true });
  } catch {
    /* no subagents yet */
  }

  const lines = [];
  for (const { key, file, isSub } of files) {
    const st = (state[key] ??= { off: 0, counts: {}, ref: null, lastId: null, said: false });
    if (st.said) continue;
    scan(file, st, isSub, state.__since);
    const v = st.ref && verdict(st);
    if (!v) continue;
    st.said = true;
    if (!isSub) {
      lines.push(
        `[model-fallback] this session: ${v.n} of ${v.total} turns answered by ${v.models}, below ${st.ref} — a ` +
          'safety-classifier fallback (re-run on an older model; the transcript names which) or a manual /model switch. ' +
          'If those turns produced delivered work or a verdict, name the model in the report.',
      );
      continue;
    }
    const meta = readJson(file.replace(/\.jsonl$/i, '.meta.json'), {});
    lines.push(
      `[model-fallback] agent «${meta.description ?? key}» (${meta.agentType ?? 'agent'}${meta.finished ? '' : ', still running'}): ` +
        `${v.n} of ${v.total} turns answered by ${v.models}, below the ${st.ref} it ran on — a safety-classifier ` +
        "fallback (re-run on an older model; the transcript names which). Its result is not the requested model's work: name " +
        'the model that produced it when relaying. A re-run usually trips the same classifier, so its riskiest claims ' +
        '(a clean verdict, a fix declared safe) get proved by a test or reproduction, not trusted.',
    );
  }
  try {
    writeFileSync(sf, JSON.stringify(state));
  } catch {
    /* state lost = at worst one repeated line */
  }
  return lines.length ? lines.join('\n') : null;
}
