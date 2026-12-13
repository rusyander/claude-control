import type { DenySet } from '../../adapters/adapter.types.ts';
import type { TaskFoldState } from '../../journal/reduce/reduce.types.ts';
import { isReviewStep } from './review-mode.ts';

/**
 * Исполнитель под ведением (этап 11, P141): сеанс единицы задачи с `task.created.lead` работает
 * один — работу делит ведущий. Судья права отказывает его подагенту (`lead-worker`), но модель,
 * которой инструмент предложен, а слой человека велит звать подагентов, зовёт их — и каждый вызов
 * тратит ход. Поэтому сеансу инструмент подагента не предлагается там, где переходник умеет его
 * снять (класс `subagent` в запретах шага), а бриф говорит одной строкой, что сеанс работает один.
 * Отказ судьи остаётся страховкой для CLI, который снять инструмент не умеет.
 * Чат под ведением только наблюдается; шаг ревью — не исполнитель (его дорожки — подагенты ревью).
 */

export const isLeadWorker = (
  state: Pick<TaskFoldState, 'created'>,
  stepKind: string | undefined,
): boolean => state.created?.lead !== undefined && stepKind !== 'chat' && !isReviewStep(stepKind);

export const LEAD_WORKER_LINE =
  'This session works alone: call no subagents — the lead splits the work into units.';

export function briefWithLeadWorker(brief: string, leadWorker: boolean): string {
  if (!leadWorker) return brief;
  return brief ? `${brief}\n\n${LEAD_WORKER_LINE}` : LEAD_WORKER_LINE;
}

export function withLeadWorkerDeny(deny: DenySet, leadWorker: boolean): DenySet {
  if (!leadWorker || deny.tools.includes('subagent')) return deny;
  return { ...deny, tools: [...deny.tools, 'subagent'] };
}
