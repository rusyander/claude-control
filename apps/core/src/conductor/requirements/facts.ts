import type { Fact } from '@agentdeck/contracts/core/facts';
import type { JournalLine } from '@agentdeck/contracts/core/journal';
import { crossStepsOf } from '../../economy/cross-steps.ts';
import type { LiveTask } from '../../journal/resume.ts';
import { gateFactsOf, type CheckStanding, type GateFacts } from '../gates/index.ts';
import type {
  EvidenceReader,
  ModelToolDeps,
  SessionBinding,
} from '../model-tools/model-tools.types.ts';
import { decideRequirements } from './decide.ts';
import { evidenceProblem } from './evidence.ts';
import { citedEvidence, requirementsInputOf } from './journal-view.ts';
import type {
  EvidenceStanding,
  RequirementsDecision,
  RequirementsInput,
} from './requirements.types.ts';
import { detectMoves } from './moves-detect.ts';
import { moveReason, movesOf, type Move } from './moves.ts';
import { unitRequirementScope, withinScope } from './unit-scope.ts';

/**
 * Факты после шага (02:43-47): каждая запись, на которую опирается «покрыто», перечитывается —
 * тем же судом, что `step_done` (запись, ключ на текущем дереве, охват изменённых файлов), —
 * дифф единицы против базы, последние записи проверок для ворот. Шаг мог закончиться давно:
 * свежесть на момент заявления ничего не говорит о дереве сейчас (G22).
 *
 * Дифф единицы не прочитался — отказ (`git.diff-unit`, `onUnknown: refuse`): судить «покрыто»
 * против неизвестного набора изменений нельзя, и «ничего не изменено» им не подставляется.
 */

export interface PostStepDeps {
  records: ModelToolDeps['records'];
  evidence: EvidenceReader;
}

export interface PostStepFacts {
  input: RequirementsInput;
  decision: RequirementsDecision;
  changed: string[];
  gates: Omit<GateFacts, 'redBefore' | 'stepDefId'>;
}

const why = (f: Fact<unknown>): string => ('unknown' in f ? f.unknown : 'absent');

async function standingOf(
  task: LiveTask,
  b: SessionBinding,
  recordId: string,
  changed: Fact<string[]>,
  deps: PostStepDeps,
): Promise<EvidenceStanding> {
  const record = deps.records(recordId, task.taskId);
  if ('unknown' in record) return { unknown: `record: ${record.unknown}` };
  const now: Awaited<ReturnType<EvidenceReader['now']>> =
    'value' in record ? await deps.evidence.now(task, b, record.value) : { absent: true };
  if ('unknown' in now) return { unknown: `key on the current tree: ${now.unknown}` };
  const problem = evidenceProblem({ record, now, changed }, task.taskId);
  return problem === null ? 'current' : { stale: `${problem.code}: ${problem.detail}` };
}

async function checkStanding(
  task: LiveTask,
  b: SessionBinding,
  recordId: string,
  deps: PostStepDeps,
): Promise<Fact<CheckStanding>> {
  const record = deps.records(recordId, task.taskId);
  if (!('value' in record)) return 'unknown' in record ? record : { unknown: 'record missing' };
  const now = await deps.evidence.now(task, b, record.value);
  if (!('value' in now)) return { unknown: `key on the current tree: ${why(now)}` };
  return {
    value: { recordId, verdict: record.value.verdict, current: now.value.key === record.value.key },
  };
}

/** Не второе ревью этой единицы уже подало заявление: её судит ревью, а не одна запись. */
function hasOwnReview(task: LiveTask, lines: readonly JournalLine[], unitId: string): boolean {
  const cross = crossStepsOf(lines);
  return Object.entries(task.state.steps).some(
    ([stepId, s]) =>
      s.unitId === unitId && s.stepKind === 'review' && s.claim !== undefined && !cross.has(stepId),
  );
}

export async function postStepFacts(
  task: LiveTask,
  b: SessionBinding,
  lines: readonly JournalLine[],
  stepDefId: string,
  deps: PostStepDeps,
): Promise<Fact<PostStepFacts>> {
  const changed = await deps.evidence.changed(task, b);
  if (!('value' in changed)) return { unknown: `unit diff: ${why(changed)}` };
  // Единица деления судит только свои требования: чужие доказательства против своего диффа
  // перечитывать нельзя — они «устаревают» и возвращают соседям `open` (`unit-scope.ts`).
  const splitId = task.state.units[b.unitId]?.splitId ?? null;
  // Переходы (G1): правка этого шага могла изменить код, на который опирался чужой вердикт.
  // Требование, перешедшее к этой единице, она судит уже сейчас; ничьё (`to: null`) судит интеграция.
  const fresh = detectMoves(task.state, lines, b.unitId, changed.value);
  const mine = fresh.filter((m) => m.to === b.unitId);
  const held = unitRequirementScope(task.state, lines, b.unitId);
  const scope = held && mine.length > 0 ? new Set([...held, ...mine.map((m) => m.id)]) : held;
  const own = withinScope(requirementsInputOf(lines), scope);
  const movedIn = new Map<string, Move>();
  for (const m of movesOf(task.state, lines).values()) if (scope?.has(m.id)) movedIn.set(m.id, m);
  for (const m of mine) movedIn.set(m.id, m);
  // Заявления шагов ДРУГИХ единиц того же деления помечены чужими (P216): ревью соседа n/a
  // этой единицы не подтверждает — отпуск соседа оставляет требование открытым у держателя.
  const judged =
    scope && splitId !== null
      ? {
          ...own,
          claims: own.claims.map((c) => {
            const by = task.state.steps[c.stepId]?.unitId;
            return by !== undefined && by !== b.unitId && task.state.units[by]?.splitId === splitId
              ? { ...c, foreign: true as const }
              : c;
          }),
        }
      : own;
  const evidence: Record<string, EvidenceStanding> = {};
  for (const id of citedEvidence(judged))
    evidence[id] = await standingOf(task, b, id, changed, deps);
  // Строки запроса единицы деления закрывает подтверждение ревью (G2b): шаг ревью или единица,
  // чьё ревью уже заявлено (рабочий шаг после него — круг ответа), не принимает одной записи.
  const reviewing = b.stepKind === 'review' || hasOwnReview(task, lines, b.unitId);
  const input: RequirementsInput = {
    ...judged,
    evidence,
    ...(movedIn.size > 0
      ? {
          moved: [...movedIn.values()].map((m) => ({
            id: m.id,
            at: m.at,
            reason: moveReason(m, task.state),
          })),
        }
      : {}),
    ...(scope !== null && splitId !== null && reviewing ? { reviewSettles: true } : {}),
  };
  const decision = {
    ...decideRequirements(input),
    ...(fresh.length > 0 ? { moved: fresh } : {}),
  };
  const view = gateFactsOf(lines, stepDefId, task.state.units, b.unitId);
  const checks: Record<string, Fact<CheckStanding>> = {};
  for (const [checkId, recordId] of Object.entries(view.latestRecords))
    checks[checkId] = await checkStanding(task, b, recordId, deps);
  return {
    value: {
      input,
      decision,
      changed: changed.value,
      gates: {
        requirements: decision,
        checks,
        review: view.review ? { value: view.review } : { absent: true },
        confirmations: view.confirmations,
      },
    },
  };
}
