// A pipeline is never WAITED on unless the user asked for it (owner rulings 31.08 + 24.09 + 19.10.2026; WP10 H3).
// Reads are free — any number, any turn, no ask (19.11.2026: the old per-turn and re-read caps refused
// plain look-ups the user asked for in plain words, «посмотри пайплайн 16009»).
// Denied:
//   · a Bash command that waits AROUND a pipeline read (sleep / while / until / watch / --watch);
//   · the MCP wait tools (wait_for_pipeline / wait_for_job) — groups sat in them for hours (19.10.2026).
// Open when the user's current prompt asks to wait for / watch the pipeline.
import { readTail, sinceLastCompact, currentUserPrompt, deny } from './transcript.mjs';
import { executedText } from './shell-text.mjs';

const MCP_READ =
  /^mcp__[^_]*gitlab[^_]*__(?:list_merge_request_pipelines|list_pipelines|get_pipeline\w*|list_pipeline_jobs|list_pipeline_trigger_jobs|get_pipeline_job\w*)$/;
const MCP_WAIT = /^mcp__[^_]*gitlab[^_]*__(?:wait_for_pipeline|wait_for_job)$/;
const CLI_READ =
  /\b(?:glab\s+ci\s+(?:status|view|list|get|trace)|glab\s+(?:mr|pipeline)\s+\S*\s*--pipeline|gh\s+run\s+(?:watch|view|list)|gh\s+pr\s+checks)\b|\/api\/v4\/projects\/\S*\/pipelines\b/;
const WAIT = /\b(?:sleep|while|until|watch|timeout\s+\/t|Start-Sleep)\b|--watch\b/i;
// Opens only on an explicit ask: a wait/watch verb next to the pipeline word, not negated. A bare
// «CI» / «job» opened it before — every group stage prompt names a CI job, so groups waited freely.
const PIPE = String.raw`(?:пайплайн|пайп|джоб|pipeline|CI\b|job\b)`;
const VERB = String.raw`(?<!\p{L})(?:подожд|дожд|жд|дожид|след|отслеж|отслед|wait|watch|track|monitor|follow)`;
const ASK_NEAR = new RegExp(
  `${VERB}[\\p{L}]*[^.!?\\n]{0,40}?${PIPE}|${PIPE}[^.!?\\n]{0,25}?${VERB}`,
  'giu',
);
// «не жди», «не нужно ждать», «don't wait», «never watch» — the verb is cut out before matching.
const NEGATED_VERB = new RegExp(
  String.raw`(?<!\p{L})(?:не|нельзя|запрещ\p{L}*|never|not|don'?t|do not|no need to)\s+(?:\p{L}+\s+)?(?:to\s+)?${VERB}\p{L}*`,
  'giu',
);

/** The prompt explicitly asks to wait for / watch the pipeline (a negated ask is a ban, not an ask). */
export function asksForPipeline(prompt) {
  ASK_NEAR.lastIndex = 0;
  return ASK_NEAR.test(String(prompt ?? '').replace(NEGATED_VERB, ' '));
}

/** Is this tool call a pipeline read (or an MCP wait)? */
export function isPipelineRead(name, toolInput) {
  if (MCP_READ.test(String(name ?? '')) || MCP_WAIT.test(String(name ?? ''))) return true;
  if (!/^(Bash|PowerShell)$/.test(String(name ?? ''))) return false;
  return CLI_READ.test(executedText(String(toolInput?.command ?? '')) || '');
}

/** @returns {null | {decision:'deny', reason:string}} */
export default function pipelineWatchGuard(input) {
  const name = String(input?.tool_name ?? '');
  if (!isPipelineRead(name, input?.tool_input)) return null;
  const command = executedText(String(input?.tool_input?.command ?? '')) || '';
  if (!MCP_WAIT.test(name) && !WAIT.test(command)) return null;
  const records = sinceLastCompact(readTail(input?.transcript_path));
  if (asksForPipeline(currentUserPrompt(input, records))) return null;
  return deny(
    'pipeline-watch Waiting for a pipeline is forbidden — the user watches CI and says so when it should be watched. ' +
      'Reading pipelines and jobs is free (any number of snapshots); waiting in a loop or a wait tool is not. ' +
      'Report the state the last read showed (running = «идёт», never ok) and move on.',
  );
}
