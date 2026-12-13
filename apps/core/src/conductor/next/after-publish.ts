import type { StepDef } from '@agentdeck/contracts/core/scenario';
import type { TaskFoldState } from '../../journal/reduce/reduce.types.ts';
import { isIntegrationUnit } from '../gates/integrated.ts';
import type { NextAction, NextInput, OpenAfterPublish, UnitView } from './next.types.ts';

/**
 * Остаток D5 «сосед уже опубликован»: требование, которое шаг соседа извлёк о пути единицы, держит
 * она (`requirements/unit-scope.ts`, `droppedToMe`). Если она к тому мигу уже сдала MR, готовность
 * публикации его больше не читала, извлёкший сосед его не держит — задача кончалась `done` с
 * открытым требованием на базе. Поэтому сдавшая MR единица деления не уходит в конец, пока соседи
 * ещё могут извлечь требование, а открытое требование её зоны после публикации — работа ответа:
 * «отвечает», шаг ответа, затем финальная проверка и публикация снова (её готовность судит зону).
 * P216: запись зелёной интеграции (требование вернулось к ней после зелёного) здесь не читается —
 * ответа у неё нет, ход даёт `integrationRoundOf`: новый круг ворот.
 */

/** Состояния соседа, в которых его шаги ещё идут и могут извлечь требование (ревью, план). */
const EXTRACTING: ReadonlySet<string> = new Set(['planned', 'blocked', 'running']);

/** Соседи того же деления, которые ещё могут извлечь требование. */
export function extractingSiblings(state: TaskFoldState, unitId: string): string[] {
  const splitId = state.units[unitId]?.splitId;
  if (!splitId) return [];
  return (state.splits[splitId]?.units ?? []).filter(
    (id) => id !== unitId && EXTRACTING.has(state.units[id]?.state ?? ''),
  );
}

/**
 * Конец сдавшей MR рабочей единицы деления (`no-threads`, `answered`): ждать соседей, которые ещё
 * извлекают; открытое требование зоны — «отвечает» (из `published`) или закрытие с его именем
 * (ответ уже был, а требование открыто: «сдана» с ним — ложь). Прочее — без изменений.
 */
export function afterPublishHold(input: NextInput, unitId: string, action: NextAction): NextAction {
  if (action.kind !== 'end-unit') return action;
  if (action.event !== 'no-threads' && action.event !== 'answered') return action;
  const unit = input.state.units[unitId];
  if (!unit || unit.splitId === null || isIntegrationUnit(unit)) return action;
  const live = extractingSiblings(input.state, unitId);
  if (live.length > 0) {
    return {
      kind: 'wait',
      reason: `unit ${unitId} stays ${unit.state} while unit ${live.join(', ')} can still extract requirements`,
    };
  }
  const open = input.openAfterPublish?.[unitId];
  if (!open || open.labels.length === 0) return action;
  const list = open.labels.join(', ');
  return action.event === 'no-threads'
    ? {
        kind: 'end-unit',
        unitId,
        event: 'threads-found',
        reason: `requirements open after publish: ${list}`,
      }
    : {
        kind: 'end-unit',
        unitId,
        event: 'close',
        reason: `requirements still open after the answer: ${list}`,
      };
}

/**
 * «Отвечает» с открытым требованием зоны, на которое ответа ещё не было (сданной попытки шага
 * ответа после строки, открывшей требование): шаг ответа идёт снова — пропуск без нитей его не
 * закрывает.
 */
export function answerOwed(
  view: UnitView,
  def: StepDef,
  open: OpenAfterPublish | undefined,
): boolean {
  if (!open || open.labels.length === 0) return false;
  return !(view.byDef.get(def.id) ?? []).some(
    (a) => a.rec.state === 'done' && a.rec.startedSeq > open.sinceSeq,
  );
}
