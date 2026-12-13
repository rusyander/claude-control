import type { JournalLine } from '@agentdeck/contracts/core/journal';
import { isIntegrationUnit } from '../gates/integrated.ts';
import type { TaskFoldState } from '../../journal/reduce/reduce.types.ts';

/**
 * Переход требования (G1, настоящий прогон этапа 13 ts-l-03, 25.11): вердикт «выполнено» опирался
 * на код, который ПОЗЖЕ изменила другая единица деления, — вердикт перестал стоять. Ревью U1
 * подтвердило R1–R4 по `errors.ts`, потом работа U4 переименовала код, а U4 судил только R12;
 * задача кончилась `done` с кодами, которых запрос не называл. Переход записывает ядро в выводе
 * решения `requirements` шага изменившей единицы (`output.moved`), как отпуск n/a живёт в
 * строках решения: ни нового вида строки, ни второго источника истины.
 *
 * Требование переходит к изменившей единице `to` (её судят заново на новом дереве), когда все
 * затронутые держатели идут раньше неё по `after`; параллельная правка (`to: null`) не оставляет
 * единицы, которая могла бы судить, — требование судит интеграция. `from` — единицы, чьи пути
 * затронуты (id), `by` — единица, изменившая файлы, `at` — последняя строка журнала на момент
 * решения: подтверждения ДО неё требование не закрывают, нужно новое заявление её держателя.
 */

export interface Move {
  id: string;
  /** Единицы-держатели (id), чьи файлы изменены после вердикта. */
  from: string[];
  /** Единица, которая судит требование заново; `null` — судить некому, судит интеграция. */
  to: string | null;
  /** Единица, изменившая файлы (id). */
  by: string;
  /** Изменённые файлы держателей (не больше `MOVE_FILES_MAX`). */
  files: string[];
  at: number;
}

export type Moves = ReadonlyMap<string, Move>;

/** Сколько файлов хранит запись о переходе: дальше — только то, что названо. */
export const MOVE_FILES_MAX = 20;
/** Сколько файлов называет причина и бриф. */
const REASON_FILES = 5;

const capped = (items: readonly string[], max: number): string =>
  items.length <= max
    ? items.join(', ')
    : `${items.slice(0, max).join(', ')} (+${items.length - max} more)`;

/**
 * Последний переход каждого требования: из строк решения класса `requirements` шагов единиц
 * деления (`output.moved`), позднее заменяет прежнее. Шаг вне деления переходов не пишет.
 */
export function movesOf(state: TaskFoldState, lines: readonly JournalLine[]): Moves {
  const out = new Map<string, Move>();
  for (const l of lines) {
    if (l.kind !== 'decision' || !l.stepId) continue;
    const d = l.data as JournalLine<'decision'>['data'];
    if (d.class !== 'requirements') continue;
    const unitId = state.steps[l.stepId]?.unitId;
    if (!unitId || (state.units[unitId]?.splitId ?? null) === null) continue;
    for (const m of (d.output as { moved?: Move[] }).moved ?? []) out.set(m.id, m);
  }
  return out;
}

const nameOf = (state: TaskFoldState, id: string): string => state.units[id]?.name ?? id;

/** Причина открытого требования после перехода: кто изменил, что, чьё, и что делать. */
export function moveReason(move: Move, state: TaskFoldState): string {
  return `the code this verdict rested on changed: unit ${nameOf(state, move.by)} changed ${capped(move.files, REASON_FILES)} owned by unit ${move.from.map((id) => nameOf(state, id)).join(', ')} after the verdict; re-judge on this tree`;
}

/** Переход требования в брифе единицы: кто его выполнял, кто и какие файлы изменил. */
export interface MovedTo {
  by: string;
  from: string;
  files: string;
}

/**
 * Переходы, которые судит эта единица: к ней (`to`) и, для единицы интеграции, ничьи (`to: null`).
 * Бриф помечает такие строки «re-check» и называет единицы по имени.
 */
export function movedTo(
  state: TaskFoldState,
  lines: readonly JournalLine[],
  unitId: string,
): Map<string, MovedTo> {
  const out = new Map<string, MovedTo>();
  const integration = isIntegrationUnit(state.units[unitId]);
  for (const m of movesOf(state, lines).values()) {
    if (m.to !== unitId && !(m.to === null && integration)) continue;
    out.set(m.id, {
      by: nameOf(state, m.by),
      from: m.from.map((id) => nameOf(state, id)).join(', '),
      files: capped(m.files, REASON_FILES),
    });
  }
  return out;
}
