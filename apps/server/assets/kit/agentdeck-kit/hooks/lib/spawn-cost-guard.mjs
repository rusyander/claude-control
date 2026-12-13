// PreToolUse (Agent|Task|Workflow): a fan-out is the most expensive thing an agent harness can do, and
// it is invisible while it happens — subagent traffic lands in separate transcripts, so the main
// chat shows one tool call where dozens of request loops ran.
//
// Measured on a real week of usage: 96% of the spend came from subagent-heavy sessions, 68% of it
// from a single workflow fan-out; one hour of it (181 agents, one per docs page, all inheriting the
// top model) cost ~5x an ordinary working hour. A subagent that inherits the top model for
// mechanical work (translation, extraction, mechanical edits) costs roughly 15x a mid-tier one.
//
// So the rule: nothing fans out until the user has seen HOW MANY agents and ON WHICH MODEL.
// A fan-out and a top-tier spawn with a stated reason `ask` — the user may well want the expensive version,
// they just get to say so; a top-tier spawn with no reason is `deny`ed (see model routing below).
// Silence (= allow) when every spawn already names a non-top model explicitly, for the two review
// agents of a live ticket run, for tagged review lanes (review-spawn.mjs), and while the human's
// time-boxed grant for this session runs (spawn-grant.mjs; single agents only, never a workflow).
//
// Model routing (Claude only): the default model of a subagent is Sonnet. A single spawn is judged by
// the model it is PREDICTED to run (`predictModel`, the Claude Code order: model param > agent
// frontmatter unless `inherit` > CLAUDE_CODE_SUBAGENT_MODEL (`inherit` = no override) > the session model;
// CLAUDE_CODE_SUBAGENT_MODEL_FORCE drops the first two). Predicted below the
// top tier → silence. Predicted top-tier with no stated reason (a review lane, Plan, lane-xhigh, or an
// `[opus: <category> — <why>]` tag in the prompt) → deny: the model fixes the spawn by itself and the
// human is not asked about a spawn that should not have been top-tier at all (a fork included —
// it always runs the session model). A top-tier spawn WITH a reason goes through the ladder above.
// Fills (`modelFill`, applied by the dispatcher as updatedInput): a review-tagged lane-high spawn with
// no model gets the session model's alias (opus/sonnet/haiku/fable, the only names the CLI takes; a
// session on another vendor's model, or an unknown one, gets none and lane-high runs its Sonnet
// frontmatter); an Explore spawn with no model, no reason and a top-tier session gets 'sonnet'. No fill
// under FORCE (the CLI drops the model param then).
// Kill-switch: AGENTDECK_KIT_SPAWN_GUARD=0 (CLAUDE_SPAWN_GUARD=0 is honoured too, all of it);
// AGENTDECK_KIT_MODEL_ROUTING=0 (CLAUDE_MODEL_ROUTING=0 too) keeps only the legacy cheap-model door.

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { liveTicketRuns } from './ticket-run.mjs';
import { reviewSpawnAllows } from './review-spawn.mjs';
import { KIT_ROOT, cliOf, logSessionEvent, stateDir, sessionKey } from './kit-paths.mjs';
import { readTail } from './transcript.mjs';
import { activeSpawnGrant, GRANT_PHRASE } from './spawn-grant.mjs';

/** The cap IS the grant: the ticket pipeline names exactly two review agents; a third asks again. */
const TICKET_SPAWN_CAP = 2;

function takeTicketSpawn(input) {
  try {
    const dir = stateDir('stamps');
    if (!dir) return false;
    const stamp = join(dir, `ticket-spawn-${sessionKey(input).slice(0, 12) || 'x'}.stamp`);
    const n = (Number(existsSync(stamp) ? readFileSync(stamp, 'utf8') : 0) || 0) + 1;
    writeFileSync(stamp, String(n));
    return n <= TICKET_SPAWN_CAP;
  } catch {
    return false;
  }
}

/** The top, most expensive model tiers — what an unnamed model inherits in a top-model session. */
const TOP = /opus|fable|mythos/i;

const ROUTING = (input) =>
  process.env.AGENTDECK_KIT_MODEL_ROUTING !== '0' &&
  process.env.CLAUDE_MODEL_ROUTING !== '0' &&
  cliOf(input) === 'claude';

export const OPUS_TAG =
  /\[opus:\s*(root-cause|contract|planning|analysis|review-bar|open-path|retry)\s*(?:—|–|-{1,2}|:)\s*([^\]\n]{8,})\]/i;
// Mirrors of review-spawn.mjs (that file is a twin of the personal layer and stays untouched); a test
// asserts the equality.
export const REVIEW_TAG = /^(?:deep-review\s+(?:r\d+|verify)\b|review:)/i;
const LANE_HIGH = /^(?:agentdeck-kit:)?lane-high$/;
const LANE_XHIGH = /^(?:agentdeck-kit:)?lane-xhigh$/;
const KIT_PREFIX = /^agentdeck-kit:/;
// Claude Code 2.1.322 built-ins: Explore/Plan pin inherit (the env applies only under FORCE), statusline-setup
// sonnet. A fork always runs the session model and the CLI ignores a model param on it.
const BUILTIN = {
  Explore: 'inherit',
  Plan: 'inherit',
  'statusline-setup': 'sonnet',
  fork: 'inherit',
};
const reviewLane = (arg) =>
  REVIEW_TAG.test(String(arg?.description ?? '').trim()) &&
  LANE_HIGH.test(String(arg?.subagent_type ?? ''));

const claudeDir = () =>
  process.env.CLAUDE_CONFIG_DIR ||
  join(process.env.USERPROFILE || process.env.HOME || homedir(), '.claude');

/**
 * Frontmatter `model:` of an agent type: a model, 'inherit', or null (no file / no model line). The
 * kit's own agents (`agentdeck-kit:<name>`) come from the kit; a bare name looks in the project, then
 * the user's directory, then the kit.
 */
export function definitionModel(type, cwd) {
  if (Object.hasOwn(BUILTIN, type)) return BUILTIN[type];
  const name = type.replace(KIT_PREFIX, '');
  if (!/^[\w.-]+$/.test(name)) return null; // another plugin's agent (plugin:name): unknown, the env decides
  const kit = join(KIT_ROOT, 'agents');
  const dirs = KIT_PREFIX.test(type)
    ? [kit]
    : [cwd ? join(String(cwd), '.claude', 'agents') : '', join(claudeDir(), 'agents'), kit];
  for (const dir of dirs) {
    if (!dir) continue;
    let text;
    try {
      text = readFileSync(join(dir, `${name}.md`), 'utf8');
    } catch {
      continue;
    }
    const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---/)?.[1].match(/^model:\s*['"]?([\w.[\]-]+)/m);
    return m ? m[1] : null;
  }
  return null;
}

/**
 * CLAUDE_CODE_SUBAGENT_MODEL as the CLI applies it: the process env only — the CLI puts the `env` of every
 * source it loaded there, and a settings file it did not load (`--setting-sources` without `user`) never
 * counts. `inherit` means the session model, so it is no override.
 */
function envSubagentModel() {
  const v = String(process.env.CLAUDE_CODE_SUBAGENT_MODEL ?? '').trim();
  return v && v.toLowerCase() !== 'inherit' ? v : null;
}

/** CLAUDE_CODE_SUBAGENT_MODEL_FORCE: the CLI drops the call's model param and the definition's model. */
const forceEnv = () =>
  /^(?:1|true|yes|on)$/i.test(String(process.env.CLAUDE_CODE_SUBAGENT_MODEL_FORCE ?? '').trim());

/** Model of the calling session: the last real assistant row, else ANTHROPIC_MODEL; null = unknown. */
function sessionModel(input) {
  try {
    const recs = readTail(String(input?.transcript_path ?? ''), 512 * 1024, 200);
    for (let i = recs.length - 1; i >= 0; i--) {
      const m = recs[i]?.type === 'assistant' ? String(recs[i]?.message?.model ?? '') : '';
      if (m && m !== '<synthetic>') return m;
    }
  } catch {
    /* unreadable transcript: the fallback below */
  }
  return process.env.ANTHROPIC_MODEL || null;
}

/** The session model for a verdict: unknown → 'opus' (assume the expensive one). */
export const parentModel = (input) => sessionModel(input) || 'opus';

const ALIAS = /claude-(opus|sonnet|haiku|fable)|^(opus|sonnet|haiku|fable)\b/i;
/** The alias the CLI takes for the session model (a full id, `[1m]` included, folds to it), or null. */
function sessionAlias(input) {
  const m = sessionModel(input)?.match(ALIAS);
  return m ? (m[1] || m[2]).toLowerCase() : null;
}

/** {model, source}: what Claude Code 2.1.322 runs (param > frontmatter unless inherit > env if no model > session). */
export function predictModel(arg, input) {
  const type = String(arg?.subagent_type ?? '').trim() || 'general-purpose';
  // A fork runs the session model whatever `model` says (the CLI ignores the param on it).
  if (type === 'fork') return { model: parentModel(input), source: 'fork runs the session model' };
  if (forceEnv()) {
    // FORCE: the call's model and the definition's (`inherit` included — CLI 2.1.322 `IJe` drops a string
    // `inherit` too) are dropped, so the env wins for Explore/Plan as well; no env → the session model.
    const forced = envSubagentModel();
    return forced
      ? { model: forced, source: 'CLAUDE_CODE_SUBAGENT_MODEL (forced)' }
      : { model: parentModel(input), source: 'session model' };
  }
  const explicit = String(arg?.model ?? '').trim();
  if (explicit) return { model: explicit, source: 'model param' };
  // A review lane gets the session model only where modelFill can name it; otherwise its frontmatter runs.
  if (reviewLane(arg) && sessionAlias(input))
    return { model: parentModel(input), source: 'review spawn, session model filled in' };
  const def = definitionModel(type, input?.cwd);
  if (def && def !== 'inherit') return { model: def, source: `${type} frontmatter` };
  if (def === null) {
    const env = envSubagentModel();
    if (env) return { model: env, source: 'CLAUDE_CODE_SUBAGENT_MODEL' };
  }
  return {
    model: parentModel(input),
    source: def === 'inherit' ? `${type} inherits the session model` : 'session model',
  };
}

/** Why a top-tier spawn may run, or null. */
export function opusReason(arg) {
  const type = String(arg?.subagent_type ?? '');
  if (reviewLane(arg)) return 'review';
  if (type === 'Plan') return 'planning';
  if (LANE_XHIGH.test(type)) return 'open-path';
  const tag = String(arg?.prompt ?? '').match(OPUS_TAG);
  return tag ? tag[1].toLowerCase() : null;
}

/**
 * updatedInput for a spawn whose missing model the dispatcher fills in, or null (= leave the call as typed):
 * - a review-tagged lane-high spawn with no model → the session model's alias (a reviewer is never weaker than
 *   the author, and lane-high itself is Sonnet by frontmatter); no alias (another vendor's model, an unknown
 *   session) → none, the frontmatter runs;
 * - an Explore spawn (pins inherit) with no model, no reason tag and a top-tier session → 'sonnet'.
 */
export function modelFill(input) {
  if (process.env.AGENTDECK_KIT_SPAWN_GUARD === '0' || process.env.CLAUDE_SPAWN_GUARD === '0')
    return null;
  if (!ROUTING(input) || forceEnv()) return null;
  const tool = String(input?.tool_name ?? '');
  const arg = input?.tool_input ?? {};
  if ((tool !== 'Agent' && tool !== 'Task') || String(arg.model ?? '').trim()) return null;
  if (reviewLane(arg)) {
    const alias = sessionAlias(input);
    if (!alias || alias === definitionModel(String(arg.subagent_type), input?.cwd)) return null;
    return { ...arg, model: alias };
  }
  if (
    String(arg.subagent_type ?? '').trim() === 'Explore' &&
    !opusReason(arg) &&
    TOP.test(parentModel(input))
  ) {
    return { ...arg, model: 'sonnet' };
  }
  return null;
}

const TAG_HELP = '[opus: root-cause|contract|planning|analysis|review-bar|open-path|retry — <why>]';
const topDeny = (arg, p) =>
  String(arg.subagent_type ?? '') === 'fork'
    ? `[model-routing] A fork always runs the session model (${p.model}) and ignores the model param. Spawn lane-high / lane-medium ` +
      `(Sonnet) with the needed context written into the prompt, or add ${TAG_HELP} to the prompt if the fork really needs the top model, and retry.`
    : `[model-routing] Top-tier spawn with no stated reason (${String(arg.subagent_type || 'general-purpose')}: ${p.model} via ${p.source}). ` +
      `Default is Sonnet for work the plan already settled (a described fix, translation and its comparison, wiring by an existing ` +
      `pattern, tests, docs, re-verification): pass model: 'sonnet' — lane-high, lane-medium, mechanical-worker, readonly-researcher ` +
      `are Sonnet by frontmatter. The top model only where digging remains: add ${TAG_HELP} to the prompt and retry, or use lane-xhigh.`;

/** @returns {null | {decision:'ask'|'deny', reason:string}} */
export default function spawnCostGuard(input) {
  if (process.env.AGENTDECK_KIT_SPAWN_GUARD === '0' || process.env.CLAUDE_SPAWN_GUARD === '0')
    return null;
  const tool = String(input?.tool_name ?? '');
  const arg = input?.tool_input ?? {};

  if (tool === 'Agent' || tool === 'Task') return oneAgent(arg, input);
  if (tool === 'Workflow') return workflow(arg, input);
  return null;
}

function oneAgent(arg, input) {
  // Local model run (AGENTDECK_KIT_VARIANT=local): nothing is billed and the CLI cannot pick a
  // smaller model, so the question has no answer; headless it turned into a denial and stopped
  // every subagent (live Qwen Code run 08.10). Workflow fan-outs still ask.
  if ((process.env.AGENTDECK_KIT_VARIANT ?? '').trim() === 'local') return null;
  let model = String(arg.model ?? '');
  let via = '';
  if (ROUTING(input)) {
    const p = predictModel(arg, input);
    if (!TOP.test(p.model)) return null; // runs Sonnet/Haiku/another vendor: nothing to warn about
    // Explore: the dispatcher fills 'sonnet' in, so the call needs no verdict.
    if (!opusReason(arg))
      return modelFill(input) ? null : { decision: 'deny', reason: topDeny(arg, p) };
    model = p.model;
    via = ` (${p.source})`;
  } else if (model && !TOP.test(model)) return null; // legacy cheap door
  // Ticket pipeline review pass: both agents are named in the skill and granted with the ticket.
  // Asking about them turns an autonomous run into a dialogue.
  if (liveTicketRuns(input).length && takeTicketSpawn(input)) return null;
  // Tagged review lanes spawn unasked, up to a per-session cap.
  if (reviewSpawnAllows(input, arg)) return null;
  const what = String(arg.description ?? arg.subagent_type ?? 'subagent').slice(0, 60);
  // The human's time-boxed grant for THIS session (spawn-grant.mjs) — the only door the user opens
  // by typing; one line per spawn it lets through, so the session log shows what rode on it.
  const grant = activeSpawnGrant(input);
  if (grant) {
    logSessionEvent(input, { kind: 'spawn-granted', what, model, until: grant.until });
    return null;
  }
  const on = model ? `on ${model}${via}` : 'with no model named — it inherits the session model';
  return {
    decision: 'ask',
    reason:
      `Spawning subagent "${what}" ${on}. A subagent runs its own request loop, invisible in the main ` +
      'chat. For mechanical work (translation, fact extraction, repetitive edits) a smaller model ' +
      'costs roughly 15x less. Allow as is? To stop this question for up to 24 h, the user types in ' +
      `chat: ${GRANT_PHRASE.en} / ${GRANT_PHRASE.ru}`,
  };
}

// The human's spawn grant does NOT cover a workflow: the grant answers "spawn an agent when you need
// one", a workflow multiplies agents per item (the measured 181-agent hour was one), so its count and
// models still get a look every time.
function workflow(arg, input) {
  const routing = ROUTING(input);
  const forced = routing ? process.env.CLAUDE_CODE_WORKFLOW_SUBAGENT_MODEL || '' : '';
  // What an agent() with no model runs: the forced model, the env default, else the session model.
  const dflt = routing ? forced || envSubagentModel() || parentModel(input) : 'the session model';
  const src = String(arg.script ?? '');
  // scriptPath / saved name: the body is not in the tool input, so the count cannot be read.
  // Ask anyway — an unreadable fan-out is exactly the case that needs a human look.
  if (!src) {
    const ref = String(arg.scriptPath ?? arg.name ?? 'a script on disk');
    return {
      decision: 'ask',
      reason:
        `Workflow from "${ref}" — the script body is not in the call, so the agent count and models ` +
        `cannot be seen. Every agent() without a model runs on ${dflt}. Run it?`,
    };
  }

  const sites = [...src.matchAll(/\bagent\s*\(/g)];
  if (!sites.length) return null;

  // A site counts as priced only when a model is named inside its own opts object. Cheap textual
  // check on the tail of the call — a script that names the model somewhere far away is not
  // trusted, and being wrong here only costs one extra confirmation.
  let unpriced = 0;
  let topPriced = 0;
  for (const [n, site] of sites.entries()) {
    // Stop at the next spawn site, or a model named on a LATER call is credited to this one.
    const stop = Math.min(sites[n + 1]?.index ?? src.length, site.index + 400);
    const tail = src.slice(site.index, stop);
    const model = tail.match(/model\s*:\s*['"`]([^'"`]+)/);
    if (!model) unpriced++;
    else if (TOP.test(model[1])) topPriced++;
  }
  if (forced) {
    // The forced model overrides every site.
    topPriced = TOP.test(forced) ? sites.length : 0;
    unpriced = 0;
  }
  const counts = forced
    ? `all ${sites.length} forced onto ${forced} by CLAUDE_CODE_WORKFLOW_SUBAGENT_MODEL`
    : `${unpriced} with no explicit model (run on ${dflt})${topPriced ? `, ${topPriced} explicitly on the top model` : ''}`;
  const unpricedTop = routing && !TOP.test(dflt) ? 0 : unpriced;
  if (!unpricedTop && !topPriced) return null; // every spawn resolves to a cheaper model

  const perItem = /\b(parallel|pipeline)\s*\(/.test(src);
  const scale = perItem
    ? ' It uses parallel/pipeline — each call multiplies by the item count, so the real agent count is several times higher.'
    : '';
  const name = (src.match(/name\s*:\s*['"`]([^'"`]+)/) ?? [null, 'unnamed'])[1];

  return {
    decision: 'ask',
    reason:
      `Workflow "${name}": ${sites.length} agent spawn sites, ${counts}.${scale} ` +
      'Routine stages are cheaper on a smaller model; keep the top model for judges and synthesis. Run as is?',
  };
}
