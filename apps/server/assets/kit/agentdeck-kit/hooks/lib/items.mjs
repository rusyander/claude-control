// Kit hook core: every guard is its own item file `hooks/<name>.mjs`, so the panel can switch each
// one off (a switched-off item is simply absent from the composed kit). One dispatcher process per
// hook event (`lib/run.mjs <event>`) imports only the items present and runs them over ONE parsed
// input — a node cold start costs ~80-150 ms on Windows, and four checks on every edit must not pay it
// four times. An item that throws is skipped: one broken check never disables the others.
//
// Item contract: `export const hooks = { <event>: spec }`, where spec is a function, or
// `{ tools: RegExp, run }` for tool events. Events:
//   pre          PreToolUse         (input) → null | {decision:'deny'|'ask', reason}
//   rules        PreToolUse, after the verdict, only when every guard stayed silent → string | null
//                | {decision:'deny', reason, context} (rule-injector's card gate)
//   post-edit    PostToolUse on Write/Edit → string | null
//   post-any     PostToolUse on any tool → string | null
//   post-fail    PostToolUseFailure (a call that ended non-zero gets only this) → string | null
//   stop        Stop               → null | {decision:'block', reason}
//   prompt       UserPromptSubmit   (input, prompt) → string | null
//   session      SessionStart       → string | null
//   precompact   PreCompact         → string | null
//   postcompact  PostCompact        → null | {systemMessage, context}
//
// Input arrives in whatever shape the calling CLI uses; `normalize` (kit-paths.mjs) turns it into
// Claude's, and a Codex `apply_patch` over N files becomes N calls judged one by one.
import { existsSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  ASKLESS,
  KIT_ROOT,
  callKey,
  cliOf,
  isHandInstalled,
  logSessionEvent,
  normalize,
  sessionEvents,
  withCommon,
} from './kit-paths.mjs';
import { CAP, cap, readInput } from './dispatch.mjs';
import recordPrompt from './prompt/record-prompt.mjs';
import { isSyntheticPrompt } from './transcript.mjs';

export const HOOKS_DIR = join(KIT_ROOT, 'hooks');

/** Run order per event. A name absent from disk (switched off in the panel) is skipped. */
export const MANIFEST = {
  pre: [
    'git-guard',
    'forge-merge-guard',
    'mcp-shape-guard',
    'destructive-consent',
    'secret-guard',
    'nvm-use-guard',
    'bg-wait-guard',
    'inline-edit-guard',
    'import-weight-guard',
    'agent-doc-location',
    'review-report-guard',
    'language-guard',
    'task-ledger',
    'agent-prompt-guard',
    'spawn-cost-guard',
    'local-discipline',
    'doc-size-guard',
    'read-discipline',
    'todo-throttle',
    'gate-at-end',
    'check-cost',
    'verify-throttle',
    'search-discipline',
    'review-publish-guard',
    'pipeline-watch-guard',
    // Last on purpose: the only item that may touch the network (one `git fetch` before a publish),
    // so every cheaper refusal — git-guard's consent above all — gets to refuse first.
    'push-sieves',
    // After every verdict: it stamps the start of a call that will run, so nothing may refuse after it.
    'cmd-duration',
  ],
  rules: ['node-tmp-hint', 'bg-wait-guard', 'rule-injector'],
  'post-edit': ['format-on-edit', 'doc-bloat-guard', 'doc-daily-review'],
  'post-any': [
    'context-watch',
    'review-publish-guard',
    'cmd-duration',
    'persisted-output-hint',
    'batch-nudge',
    // Deep-review lane and single `review:` subagents only (silent elsewhere): the context cap and the batch line.
    'lane-budget',
    'watch-keepalive',
  ],
  'post-fail': ['cmd-duration'],
  // verify-at-stop first: its block makes the model run the gate and write the summary again, and
  // that summary is what reply-language judges — the other order costs a possible third turn.
  // task-ledger after it: the ledger lines are written before a report or summary is redone; it bounds
  // itself by its own feedback record, so an earlier gate's block cannot hide it.
  stop: [
    'verify-at-stop',
    'task-ledger',
    'review-report-guard',
    'reply-language',
    'watch-keepalive',
  ],
  prompt: [
    'figma-hint',
    'verify-hard-hint',
    'gate-defer-hint',
    'docs-order-hint',
    'skill-hint',
    // Also on synthetic prompts (PROMPT_ON_SYNTHETIC): a subagent's result arrives as one.
    'model-fallback-hint',
  ],
  session: [
    'context-budget',
    'project-onboard-check',
    'doc-hygiene-autoclean',
    'review-sync-brief',
    'node-need-brief',
    // Core task step after a compaction only (compactCards); silent everywhere else.
    'rule-injector',
  ],
  precompact: ['rule-injector', 'precompact-checkpoint'],
  postcompact: ['clear-advisor'],
};

const EVENT_NAME = {
  pre: 'PreToolUse',
  'post-edit': 'PostToolUse',
  'post-any': 'PostToolUse',
  'post-fail': 'PostToolUseFailure',
  stop: 'Stop',
  prompt: 'UserPromptSubmit',
  session: 'SessionStart',
  precompact: 'PreCompact',
  postcompact: 'PostCompact',
};

export const TOOLS = {
  BASH: /^(Bash|PowerShell)$/,
  EDIT: /^(Write|Edit|NotebookEdit)$/,
  /** The doc guards also judge a multi-part edit (Claude MultiEdit, OpenCode multiedit) as the sum of its parts. */
  DOC_EDIT: /^(Write|Edit|MultiEdit|NotebookEdit)$/,
  SPAWN: /^(Agent|Task|SendMessage|Workflow)$/,
  CTX: /^(Read|Grep|Glob|TodoWrite|Bash|PowerShell)$/,
  /** A forge or tracker MCP server under any configured name, the panel's bridge included. */
  FORGE: /^mcp__[^_]*(?:gitlab|github|atlassian|jira|confluence)[^_]*__/i,
  /** The same code-forge servers in opencode's `<server>_<tool>` form. */
  FORGE_OPENCODE: /^[\w-]*(?:gitlab|github)[\w-]*_/i,
};

const BASH_EDIT = new RegExp(`${TOOLS.BASH.source}|${TOOLS.EDIT.source}`);

/**
 * The tools each pre item judges, known BEFORE its import: a call imports only the items it can reach.
 * Importing all ~23 on every call cost a Read 123 ms against 92 ms for a per-tool dispatcher (measured
 * 18.10.2026). Mirrors each item's own `hooks.pre.tools` — a kit test compares the two, so a new or
 * widened item fails the suite instead of silently skipping a tool. An item absent here is always
 * imported.
 */
export const PRE_TOOLS = {
  'git-guard': TOOLS.BASH,
  'forge-merge-guard': new RegExp(
    `${TOOLS.BASH.source}|${TOOLS.FORGE.source}|${TOOLS.FORGE_OPENCODE.source}`,
    'i',
  ),
  // Same pattern as lib/mcp-shape-guard.mjs WRAPPED (Claude and opencode tool-name forms).
  'mcp-shape-guard': /^(?:mcp__[^_]*gitlab[^_]*__|[\w-]*gitlab[\w-]*_)mr_discussions$/i,
  'destructive-consent': TOOLS.BASH,
  'secret-guard': BASH_EDIT,
  'nvm-use-guard': TOOLS.BASH,
  'bg-wait-guard': TOOLS.BASH,
  'inline-edit-guard': TOOLS.BASH,
  'import-weight-guard': TOOLS.EDIT,
  'agent-doc-location': TOOLS.DOC_EDIT,
  'review-report-guard': TOOLS.EDIT,
  'language-guard': TOOLS.DOC_EDIT,
  'task-ledger': TOOLS.EDIT,
  'agent-prompt-guard': TOOLS.SPAWN,
  'spawn-cost-guard': TOOLS.SPAWN,
  'local-discipline': /^(Bash|PowerShell|Agent|Task)$/,
  'doc-size-guard': TOOLS.CTX,
  'read-discipline': TOOLS.CTX,
  'todo-throttle': TOOLS.CTX,
  'gate-at-end': TOOLS.CTX,
  'check-cost': TOOLS.BASH,
  'verify-throttle': TOOLS.CTX,
  'search-discipline': TOOLS.CTX,
  'review-publish-guard': new RegExp(
    `${TOOLS.BASH.source}|${TOOLS.EDIT.source}|${TOOLS.FORGE.source}`,
    'i',
  ),
  'pipeline-watch-guard': new RegExp(`${TOOLS.BASH.source}|${TOOLS.FORGE.source}`, 'i'),
  'push-sieves': TOOLS.BASH,
  'cmd-duration': TOOLS.BASH,
};

/** `<kit>` in any text the model reads → the real kit root, so a printed command runs as is. */
const ROOT = KIT_ROOT.split('\\').join('/');
export const withRoot = (text) =>
  String(text ?? '')
    .split('<kit>')
    .join(ROOT);

/**
 * Prompt items that also run on a synthetic or empty prompt (a task notification, a continuation);
 * every other prompt item stays silent there, or each hint would fire on every subagent result.
 */
export const PROMPT_ON_SYNTHETIC = new Set(['model-fallback-hint']);

/**
 * The item modules of one event, in manifest order; `only` restricts to one item (standalone run);
 * `tools` (pre) = the tool names of this call — items that judge none of them are not even imported;
 * `names` = a set the item must belong to (null = every item).
 */
async function itemsFor(event, only = null, tools = null, names = null) {
  const out = [];
  for (const name of MANIFEST[event] ?? []) {
    if (only && name !== only.name) continue;
    if (names && !names.has(name)) continue;
    const reach = event === 'pre' && tools ? PRE_TOOLS[name] : null;
    if (reach && !tools.some((t) => reach.test(t))) continue;
    let mod = only?.module ?? null;
    if (!mod) {
      const file = join(HOOKS_DIR, `${name}.mjs`);
      if (!existsSync(file)) continue;
      try {
        mod = await import(pathToFileURL(file).href);
      } catch {
        continue;
      }
    }
    const spec = mod?.hooks?.[event];
    if (!spec) continue;
    out.push({
      name,
      tools: typeof spec === 'function' ? null : (spec.tools ?? null),
      run: typeof spec === 'function' ? spec : spec.run,
      module: mod,
    });
  }
  return out;
}

function attempt(fn, ...args) {
  try {
    return fn(...args);
  } catch {
    return null;
  }
}

const write = (obj) => process.stdout.write(JSON.stringify(obj));

/**
 * A refusal in the calling CLI's protocol. Gemini (hooks reference) and Goose (hooks docs, «stdout Is
 * the Decision Channel») read a top-level `{decision:'block', reason}` — Goose only that exact value,
 * Gemini takes `block` as an alias of `deny`. Kimi and the OpenCode shim read Claude's
 * `hookSpecificOutput.permissionDecision`, as do Claude, Qwen and Codex.
 */
const TOP_LEVEL_BLOCK = new Set(['gemini', 'goose']);

/** Gemini's names for the events whose text it injects; Goose and Kimi take none (see emitText). */
const GEMINI_EVENT = {
  PostToolUse: 'AfterTool',
  UserPromptSubmit: 'BeforeAgent',
  SessionStart: 'SessionStart',
};

/** What the session log keeps of a call: the stop gate rebuilds a turn from it on CLIs without a readable transcript. */
function callDetail(call) {
  const tool = String(call?.tool_name ?? '');
  const ti = call?.tool_input ?? {};
  if (/^(Bash|PowerShell)$/.test(tool)) return { cmd: String(ti.command ?? '').slice(0, 400) };
  if (/^(Write|Edit|MultiEdit|NotebookEdit)$/.test(tool))
    return { file: String(ti.file_path ?? ti.notebook_path ?? '') };
  return {};
}

/**
 * Guards whose refusal promises «repeat the identical call to go through». Each keeps that promise by
 * finding its own refusal in Claude's transcript (`wasJustRefused`); Qwen and Codex write theirs in
 * other formats, so there every repeat was refused again — the escape was a lie on 2 of 3 CLIs. On
 * those the dispatcher keeps the promise from the kit's session log instead. Consent gates are not
 * here: a repeat never opens them, the user's word does.
 */
export const REPEAT_ESCAPE = new Set([
  'bg-wait-guard',
  'inline-edit-guard',
  'import-weight-guard',
  'read-discipline',
  'todo-throttle',
  'gate-at-end',
  'check-cost',
  'verify-throttle',
  'search-discipline',
  'cmd-duration',
  'task-ledger',
]);

/**
 * The item whose escapable refusal this identical call repeats, from the session log — the same rule
 * `wasJustRefused` applies to Claude's transcript: the latest identical call among the last `window`
 * calls of this tool decides, and only if it was refused.
 */
export function repeatedRefusal(events, call, window = 40) {
  const tool = String(call?.tool_name ?? '');
  const key = callKey(call);
  let seen = 0;
  for (let i = events.length - 1; i >= 0 && seen < window; i--) {
    const e = events[i];
    if ((e.kind !== 'call' && e.kind !== 'deny') || e.tool !== tool) continue;
    seen++;
    if (e.key !== key) continue;
    return e.kind === 'deny' && REPEAT_ESCAPE.has(e.item) ? e.item : null;
  }
  return null;
}

/** rule-injector's `cardDenies`, loaded only for a push-sieves call; anything that throws = not certain. */
async function cardCertain(call) {
  try {
    return (await import('./rule-injector.mjs')).cardDenies(call) === true;
  } catch {
    return false;
  }
}

/** gate-at-end's engine-refusal judge, loaded only for a shell call; false on any failure. */
async function engineRefused(call) {
  if (!/^(Bash|PowerShell)$/.test(String(call?.tool_name ?? ''))) return false;
  try {
    return (await import('./gate-at-end.mjs')).engineRefusedCall(call) === true;
  } catch {
    return false;
  }
}

/** PreToolUse: first deny wins, otherwise the first ask; silence → situational rules may ride in. */
async function runPre(input, only) {
  const calls = normalize(input);
  const items = await itemsFor(
    'pre',
    only,
    calls.map((c) => String(c?.tool_name ?? '')),
  );
  // Standalone item runs stay out of the log: the dispatcher of the same call already writes it.
  const logged = !only && cliOf(input) !== 'claude';
  const events = logged ? sessionEvents(input) : [];
  let ask = null;
  let deny = null;
  let denied = null;
  // The rules phase below runs the card gate; only where it runs may a sieve wait for it (cardDenies).
  const cardPhase =
    !only && !isHandInstalled(cliOf(input)) && !TOOLS.SPAWN.test(String(calls[0]?.tool_name ?? ''));
  /** Calls whose push-sieves waited for a card refusal — run after all if none came. */
  const deferred = [];
  for (const call of calls) {
    const tool = String(call?.tool_name ?? '');
    const escaped = logged ? repeatedRefusal(events, call) : null;
    for (const item of items) {
      if (item.tools && !item.tools.test(tool)) continue;
      if (item.name === escaped) continue;
      // cmd-duration stamps the start of a call that will run; a consent ask the user may decline
      // would leave a stamp that later reads as a cap kill.
      if (item.name === 'cmd-duration' && (ask || deferred.includes(call))) continue;
      // A consent ask skips the rules phase, so the sieves run with it; otherwise a certain card refusal
      // makes their `git fetch` + blame wasted work (g8 26.10).
      if (item.name === 'push-sieves' && cardPhase && !ask && (await cardCertain(call))) {
        deferred.push(call);
        continue;
      }
      const v = attempt(item.run, call);
      if (!v) continue;
      if (v.decision === 'deny') {
        deny = v;
        denied = { call, item: item.name };
        break;
      }
      ask ??= v;
    }
    if (deny) break;
  }
  if (logged) {
    if (denied)
      logSessionEvent(input, {
        kind: 'deny',
        tool: String(denied.call?.tool_name ?? ''),
        key: callKey(denied.call),
        item: denied.item,
      });
    else
      for (const call of calls)
        logSessionEvent(input, {
          kind: 'call',
          tool: String(call?.tool_name ?? ''),
          key: callKey(call),
          ...callDetail(call),
        });
  }
  const sieves = items.find((i) => i.name === 'push-sieves')?.module;
  const note = sieves?.takeNote ? attempt(sieves.takeNote) : null;
  // Codex has no "ask" for a hook: an ask becomes a deny whose reason tells the model to get the
  // user's yes in chat first — the consent gate then opens on that answer (kit session log).
  const cli = cliOf(input);
  const consent = (v) =>
    v?.decision === 'ask' && ASKLESS.has(cli)
      ? {
          decision: 'deny',
          reason: `Needs the user's yes first — ask in chat, naming this exact call, then repeat it after they agree. ${v.reason}`,
        }
      : v;
  const verdict = consent(deny ?? ask);
  // Model routing: a spawn that names no model may get one filled in (spawn-cost-guard's `modelFill`: a
  // review lane gets the session model, an Explore spawn in a top-tier session gets sonnet). Claude only —
  // `updatedInput` is its hook contract and the model names are its. Rare path: the input is echoed whole.
  // Computed before the verdict: the guard stays silent on such a spawn counting on the fill, so an `ask`
  // another item (or the review cap) puts on the same call must carry it too, or the answer "yes" runs the
  // spawn without the model.
  let filled = null;
  if (cli === 'claude' && TOOLS.SPAWN.test(String(calls[0]?.tool_name ?? ''))) {
    const fill = items.find((i) => i.name === 'spawn-cost-guard')?.module?.modelFill;
    filled = fill ? attempt(fill, calls[0]) : null;
  }
  if (verdict && TOP_LEVEL_BLOCK.has(cli))
    return void write({ decision: 'block', reason: cap(withRoot(verdict.reason), CAP.pre) });
  if (verdict) {
    write({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: verdict.decision,
        permissionDecisionReason: cap(withRoot(verdict.reason), CAP.pre),
        ...(verdict.decision === 'ask' && note
          ? { additionalContext: cap(withRoot(note), CAP.pre) }
          : {}),
        ...(verdict.decision === 'ask' && filled ? { updatedInput: filled } : {}),
      },
    });
    return;
  }
  if (filled)
    return void write({
      hookSpecificOutput: { hookEventName: 'PreToolUse', updatedInput: filled },
    });
  // A hand-installed CLI takes no context from a pre hook: Goose reads any stdout but a decision as
  // a hook failure, Kimi and the OpenCode plugin only a deny, Gemini documents none for BeforeTool.
  if (only || isHandInstalled(cli)) return;
  // Spawns get no rules: their surface is the prompt, and agent-prompt-guard already owns it.
  const tool = String(calls[0]?.tool_name ?? '');
  let rules = null;
  let ceiling = 2400;
  // rule-injector's card gate: a rules item may return `{decision:'deny', reason, context}`.
  let gate = null;
  if (!TOOLS.SPAWN.test(tool)) {
    // Every rules item adds its text: a later item used to overwrite an earlier one.
    const all = [];
    for (const item of await itemsFor('rules')) {
      for (const out of calls.map((c) => attempt(item.run, c))) {
        if (out && typeof out === 'object' && out.decision === 'deny') {
          gate ??= out.reason;
          if (out.context) all.push(out.context);
        } else if (out) all.push(out);
      }
      ceiling = item.module?.MAX_RULE_CEILING ?? ceiling;
    }
    if (all.length) rules = all.join('\n\n');
  }
  // Sieves that waited for a card refusal which did not come (a parallel call of the batch took it, or
  // the gate threw): they run now, and the rules stamped above ride with their refusal.
  let late = null;
  if (!gate && deferred.length) {
    const sieve = items.find((i) => i.name === 'push-sieves');
    for (const call of deferred) {
      const v = sieve ? attempt(sieve.run, call) : null;
      if (v?.decision === 'deny') {
        late = v;
        break;
      }
      late ??= v;
    }
    const timer = items.find((i) => i.name === 'cmd-duration');
    if (!late && timer) for (const call of deferred) attempt(timer.run, call);
  }
  const lateNote =
    late?.decision !== 'deny' && deferred.length && !gate && sieves?.takeNote
      ? attempt(sieves.takeNote)
      : null;
  const context = [note, lateNote, rules].filter(Boolean).join('\n\n');
  const refusal = gate ? { decision: 'deny', reason: gate } : consent(late);
  // A top-level block has no context field: the rule text the card gate attached (the whole file that
  // lifts the gate) rides in the reason, at the rule ceiling, or the gate would lift on nothing.
  if (refusal && TOP_LEVEL_BLOCK.has(cli))
    return void write({
      decision: 'block',
      reason: context
        ? cap(withRoot(`${refusal.reason}\n\n${context}`), ceiling)
        : cap(withRoot(refusal.reason), CAP.pre),
    });
  if (refusal)
    return void write({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: refusal.decision,
        permissionDecisionReason: cap(withRoot(refusal.reason), CAP.pre),
        ...(context ? { additionalContext: cap(withRoot(context), ceiling) } : {}),
      },
    });
  if (context)
    write({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        additionalContext: cap(withRoot(context), ceiling),
      },
    });
}

// A task step of the agentdeck core (it names the step kind; `chat` is a person at the panel).
const coreStep = () => {
  const step = String(process.env.AGENTDECK_STEP_KIND ?? '').trim();
  return Boolean(step) && step !== 'chat';
};

// SessionStart lines for a human: a core task step has nobody to act on them, and each is billed on
// every turn; an onboarding offer even pulls a step off its task.
const HUMAN_SESSION = new Set([
  'context-budget',
  'project-onboard-check',
  'doc-hygiene-autoclean',
  'review-sync-brief',
]);

// The SessionStart block's cap. A core step's compaction carries the rule text pre-sent by compactCards
// (g9 review F3): 9000 there, under the CLI's 10k hook-output cut; 4000 everywhere else.
const SESSION_MAX = 4000;
const SESSION_COMPACT_MAX = 9000;
const sessionMax = (input) =>
  coreStep() && input?.source === 'compact' ? SESSION_COMPACT_MAX : SESSION_MAX;

async function runText(event, input, only, prompt, names = null) {
  const calls = event.startsWith('post-') ? normalize(input) : [input];
  const out = [];
  const group = event === 'session' && coreStep();
  for (const item of await itemsFor(event, only, null, names)) {
    if (group && HUMAN_SESSION.has(item.name)) continue;
    for (const call of calls) {
      if (item.tools && !item.tools.test(String(call?.tool_name ?? ''))) continue;
      // A session item sees the room the earlier ones left (`kit_room`): the cap clips the joined block,
      // and a clipped rule reads as the whole one. 300 = `<kit>` widening + joints.
      const used = out.reduce((n, s) => n + s.length + 2, 0);
      const arg =
        event === 'session' ? { ...call, kit_room: sessionMax(input) - used - 300 } : call;
      const msg = attempt(item.run, arg, prompt);
      if (msg && typeof msg !== 'object') out.push(msg);
    }
  }
  return out.length ? withRoot(out.join('\n\n')) : null;
}

/** Run one hook event over stdin. `only` = `{name, module}` when an item file runs standalone. */
export async function runEvent(event, raw, only = null) {
  if (!raw || typeof raw !== 'object' || !EVENT_NAME[event]) return;
  // Claude, Qwen and Codex input passes through as the same object; the hand-installed CLIs get the
  // fields the modules read (kit-paths.mjs `withCommon`).
  const input = withCommon(raw);
  const cli = cliOf(input);
  if (event === 'pre') return runPre(input, only);

  if (event === 'stop') {
    for (const item of await itemsFor('stop', only)) {
      const v = attempt(item.run, input);
      // Kimi blocks a Stop only through the deny form; its top-level `decision` is ignored (hooks docs).
      if (v && cli === 'kimi')
        return write({
          hookSpecificOutput: {
            hookEventName: 'Stop',
            permissionDecision: 'deny',
            permissionDecisionReason: withRoot(v.reason),
          },
        });
      if (v) return write({ ...v, reason: withRoot(v.reason) });
    }
    return;
  }

  if (event === 'postcompact') {
    for (const item of await itemsFor('postcompact', only)) {
      const v = attempt(item.run, input);
      if (v)
        return write({
          systemMessage: v.systemMessage,
          hookSpecificOutput: { hookEventName: 'PostCompact', additionalContext: v.context },
        });
    }
    return;
  }

  let prompt = '';
  let names = null;
  if (event === 'prompt') {
    const raw = String(input.prompt ?? '');
    prompt = isSyntheticPrompt(raw) ? '' : raw;
    // A synthetic or empty prompt is no user speech: nothing is recorded, and only the items that
    // exist for that moment run.
    if (!prompt.trim()) names = PROMPT_ON_SYNTHETIC;
    // The per-session prompt store the consent gates read — infrastructure, never an item.
    else attempt(recordPrompt, input, prompt);
  }

  // A post event fires only for a call the CLI actually ran: on CLIs whose transcript the kit cannot read
  // this `ran` is the only proof that a call let through at PreToolUse was not refused afterwards (P-20).
  // A shell run the Node engine check stopped ran no check: its `ran` says so, and gate-at-end does not
  // count it as a gate run (P-31 — Claude's side reads the same from the transcript).
  if (event.startsWith('post-') && !only && cli !== 'claude')
    for (const call of normalize(input))
      logSessionEvent(input, {
        kind: 'ran',
        tool: String(call?.tool_name ?? ''),
        key: callKey(call),
        ...((await engineRefused(call)) ? { engine: true } : {}),
      });

  const text = await runText(event, input, only, prompt, names);
  if (!text) return;
  // PreCompact output is plain text: its JSON shape is not the same on every CLI build.
  if (event === 'precompact') return void process.stdout.write(text);
  const max = event.startsWith('post-') ? CAP.post : sessionMax(input);
  // Goose runs these events for observation only and Kimi fires them and forgets: text reaches no
  // model there, so nothing is printed. Gemini takes it under its own event name.
  if (cli === 'goose' || cli === 'kimi') return;
  const name =
    cli === 'gemini' ? (GEMINI_EVENT[EVENT_NAME[event]] ?? EVENT_NAME[event]) : EVENT_NAME[event];
  write({
    hookSpecificOutput: { hookEventName: name, additionalContext: cap(text, max) },
  });
}

/** Which kit event a CLI's hook input belongs to, for an item file run on its own. */
function eventOf(input, hooks) {
  const name = String(input?.hook_event_name ?? input?.hookEventName ?? '');
  const tool = String(normalize(input)[0]?.tool_name ?? '');
  const has = (e) => Boolean(hooks[e]);
  if (name === 'PreToolUse') return has('pre') ? 'pre' : null;
  if (name === 'PostToolUse')
    return has('post-edit') && TOOLS.EDIT.test(tool)
      ? 'post-edit'
      : has('post-any')
        ? 'post-any'
        : null;
  if (name === 'PostToolUseFailure') return has('post-fail') ? 'post-fail' : null;
  if (name === 'Stop') return has('stop') ? 'stop' : null;
  if (name === 'UserPromptSubmit') return has('prompt') ? 'prompt' : null;
  if (name === 'SessionStart') return has('session') ? 'session' : null;
  if (name === 'PreCompact') return has('precompact') ? 'precompact' : null;
  if (name === 'PostCompact') return has('postcompact') ? 'postcompact' : null;
  // No event name on stdin: an item with exactly one event can still be run by hand.
  const own = Object.keys(hooks).filter((e) => e !== 'rules');
  return own.length === 1 ? own[0] : null;
}

/**
 * Is the module at `url` the process entry point. Node resolves symlinks for `import.meta.url` but keeps
 * argv[1] as given, so a symlinked `~/.claude` (stow, dotfile repos) never matched and the hook did nothing;
 * both sides are compared real. Case folds only on Windows, where paths ignore it.
 */
export function isEntry(url, argv1 = process.argv[1], platform = process.platform) {
  if (!argv1) return false;
  const real = (path) => {
    try {
      return realpathSync.native(path);
    } catch {
      return path;
    }
  };
  const entry = real(argv1);
  const own = real(fileURLToPath(url));
  return platform === 'win32' ? entry.toLowerCase() === own.toLowerCase() : entry === own;
}

/**
 * Called at the bottom of every item file: when THAT file is the process entry point (wired directly
 * in a CLI's hook config, or run by hand), read stdin and run just this item.
 */
export async function runIfMain(url, name, module) {
  if (!isEntry(url)) return;
  const input = await readInput();
  const event = input ? eventOf(input, module.hooks ?? {}) : null;
  if (event) await runEvent(event, input, { name, module });
  process.exit(0);
}
