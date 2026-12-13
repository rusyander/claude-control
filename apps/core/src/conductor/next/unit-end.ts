import type { TaskFoldState, UnitRecord } from '../../journal/reduce/reduce.types.ts';
import { asksBy } from './active.ts';
import { unitView } from './attempts.ts';
import { handOffOfDef, isHandOffDefId } from './hand-off.ts';
import { END_REASON, type Attempt, type UnitView } from './next.types.ts';
import { reviewLinkClosedByDecision } from './review-link.ts';

/**
 * Конец единицы глазами причины конца задачи (`taskEnd` в `next.ts`): провал шага, стоп-сигнал,
 * закрытие до «готово» с пределом кругов. Чистые функции над свёрткой, как и сам судья `next`.
 */

/**
 * Стоп-сигнал по любой попытке единицы (защищённый корень, F-061). Дорога пишет его в конце
 * сессии — шаг к тому мигу уже мог закончиться `done`, но единица дальше не идёт.
 */
export function stopOf(view: UnitView): string | null {
  for (const list of view.byDef.values()) {
    for (const a of list)
      if (a.rec.stops.length > 0) return `${END_REASON.stopped}: ${a.rec.stops.join('; ')}`;
  }
  return null;
}

/**
 * Единица кончилась провалом: последняя запущенная попытка какого-то шага сценария — `failed`, и
 * после неё единица ничего не запускала. Провал, за которым шли сданные или идущие попытки (круги
 * правки сменили дерево), — не конец единицы: цитата его давнего красного вводила в заблуждение
 * (rr-l-01 9f47). Пропущенные шаги после провала ничего не запускали, провал остаётся концом.
 */
export function unitFailed(state: TaskFoldState, unitId: string): string | null {
  const view = unitView(state, unitId);
  const stopped = stopOf(view);
  if (stopped) return stopped;
  const ran = (a: Attempt): boolean => a.rec.state !== 'skipped';
  const all = [...view.byDef].flatMap(([, list]) => list).filter(ran);
  // Попытки передач куска стартуют позже родителя, пока он идёт: суд шага сценария их «новее» не
  // считает, иначе родитель, проваленный после закрытой передачи, не ронял бы единицу (F-24).
  const ownRuns = [...view.byDef]
    .filter(([id]) => !isHandOffDefId(id))
    .flatMap(([, list]) => list)
    .filter(ran);
  for (const [defId, list] of view.byDef) {
    const last = list.findLast(ran);
    if (last?.rec.state !== 'failed') continue;
    const handOff = isHandOffDefId(defId);
    // Закрытая передача куска (P228) уже учла исход дочернего шага: родитель, сделавший кусок сам,
    // — работа единицы, а не её провал. Дочерний шаг стартует позже родителя и «новее» его.
    if (handOff && handOffOfDef(state, defId)?.fold.settled) continue;
    // Круг, закрытый `reenter-step` (`superseded`/`tripwire`) и не продолженный, не пропускается:
    // дорога его заканчивает (`unitNext`), а закрытая без неё единица провалена его причиной.
    const newest = handOff ? all : ownRuns;
    if (newest.some((a) => a.rec.startedSeq > last.rec.startedSeq)) continue;
    return `${defId}: ${last.rec.reason ?? 'failed'}`;
  }
  return null;
}

/**
 * Предел кругов, закрывший единицу: последний отвеченный вопрос точки 6 по шагам этой единицы.
 * Новых полей в свёртке нет — `AskRecord.source/stepId/answer` уже её хранит.
 */
export function roundCapEnd(state: TaskFoldState, unitId: string): string | null {
  const asks = asksBy(state, (a) => {
    if (a.source !== 'round-cap' || a.answer === undefined || a.stepId === null) return false;
    return state.steps[a.stepId]?.unitId === unitId;
  });
  const ask = asks.pop();
  const rec = ask?.stepId ? state.steps[ask.stepId] : undefined;
  if (!ask || !rec) return null;
  return `round cap at ${rec.stepDefId} r${rec.round}, answered «${ask.answer}»`;
}

/** Сколько требований причина конца задачи называет построчно: остальные — счётом. */
const OPEN_AT_END_ROWS = 5;

/** Причина «открытые требования без единицы, что за них отвечает»; `null` — таких нет. */
export function openAtEnd(state: TaskFoldState): string | null {
  const open = Object.values(state.requirements)
    .filter((r) => r.verdict === 'open' || r.verdict === 'unknown')
    .sort((a, b) => a.ordinal - b.ordinal);
  if (open.length === 0) return null;
  const named = open.slice(0, OPEN_AT_END_ROWS).map((r) => `R${r.ordinal}`);
  const more = open.length - named.length;
  return `requirements open at the end, no unit acting on them: ${named.join(', ')}${more > 0 ? ` and ${more} more` : ''}`;
}

/**
 * Конец каждой закрытой единицы для причины задачи: по первой одной вторая единица (её гонка и
 * предел кругов, rr-l-01 e192c730) не была названа вовсе. Пусто — ни одна единица не провалилась.
 */
export function unitEnds(
  state: TaskFoldState,
  counted: readonly [string, UnitRecord][],
  publishes: boolean,
): string[] {
  const ends: string[] = [];
  for (const [unitId, unit] of counted) {
    const failed = unitFailed(state, unitId);
    if (failed) {
      ends.push(`unit ${unitId}: ${failed}`);
      continue;
    }
    // Сценарий с публикацией, а единица закрыта до «готово» (человек остановил круги) — не сдана.
    if (publishes && unit.state === 'closed' && !reviewLinkClosedByDecision(state, unitId)) {
      const cap = roundCapEnd(state, unitId);
      ends.push(`unit ${unitId}: closed before ready to publish${cap ? `: ${cap}` : ''}`);
    }
  }
  return ends;
}
