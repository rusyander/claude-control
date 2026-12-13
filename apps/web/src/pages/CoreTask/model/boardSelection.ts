import type { BoardCard } from '@agentdeck/contracts/core/board';
import { cardsByColumn } from '@entities/CoreTask';

/**
 * Выбор карточек доски для массовых ходов: чистые функции над ответом ядра, без запросов и без
 * языка. Выбрать можно только запись («Входящие», «Очередь»), у которой ядро разрешило хотя бы
 * один ход: задачу ведёт журнал, а не человек, у неё ходов нет.
 */

/** Выбранные карточки: тот же `Set` не меняется на месте — каждый шаг отдаёт новый. */
export type Selection = ReadonlySet<string>;

export const EMPTY_SELECTION: Selection = new Set();

/** Карточку можно выбрать: запись, у которой ядро разрешило ход. */
export function selectable(card: Pick<BoardCard, 'kind' | 'moves'>): boolean {
  return card.kind === 'entry' && card.moves.length > 0;
}

export function toggle(selection: Selection, id: string): Selection {
  const next = new Set(selection);
  if (!next.delete(id)) next.add(id);
  return next;
}

/**
 * Диапазон от якоря до карточки включительно, по порядку колонки на экране. Нет якоря или якорь не
 * в этой колонке (ушёл, другая колонка) — диапазона нет, переключается одна карточка.
 */
export function rangeIds(anchor: string | null, id: string, ordered: readonly string[]): string[] {
  const from = anchor === null ? -1 : ordered.indexOf(anchor);
  const to = ordered.indexOf(id);
  if (from < 0 || to < 0) return [id];
  return ordered.slice(Math.min(from, to), Math.max(from, to) + 1);
}

/** Диапазон добавляется к выбору; карточка, уже выбранная, остаётся. */
export function addRange(selection: Selection, ids: readonly string[]): Selection {
  const next = new Set(selection);
  for (const id of ids) next.add(id);
  return next;
}

/**
 * После перечитки доски: исчезнувшие и ставшие невыбираемыми карточки выпадают из выбора. Нечего
 * убирать — тот же объект, чтобы состояние не менялось без причины.
 */
export function prune(selection: Selection, cards: readonly BoardCard[]): Selection {
  if (selection.size === 0) return selection;
  const alive = new Set(cards.filter(selectable).map((c) => c.id));
  const kept = [...selection].filter((id) => alive.has(id));
  return kept.length === selection.size ? selection : new Set(kept);
}

/** Выбранные карточки в порядке `cards` (порядок показа), а не порядке щелчков. */
export function selectedCards(selection: Selection, cards: readonly BoardCard[]): BoardCard[] {
  return cards.filter((c) => selection.has(c.id));
}

export type PickMode = 'toggle' | 'range';

/** Что делает нажатие на плитку: Ctrl/Cmd — переключить, Shift — диапазон, иначе окно карточки. */
export function clickIntent(
  canSelect: boolean,
  keys: { ctrlKey: boolean; metaKey: boolean; shiftKey: boolean },
): 'open' | PickMode {
  if (!canSelect) return 'open';
  if (keys.ctrlKey || keys.metaKey) return 'toggle';
  if (keys.shiftKey) return 'range';
  return 'open';
}

export interface PickResult {
  selection: Selection;
  /** Якорь следующего диапазона: последняя карточка, которой коснулись. */
  anchor: string;
}

/**
 * Щелчок по карточке: переключение или диапазон от якоря по порядку колонки на экране. Диапазон
 * из одной карточки (нет якоря, якорь в другой колонке) — обычное переключение.
 */
export function pickResult(
  selection: Selection,
  anchor: string | null,
  card: Pick<BoardCard, 'id' | 'column'>,
  mode: PickMode,
  shown: readonly BoardCard[],
): PickResult {
  const inColumn = cardsByColumn(shown)[card.column];
  const column = inColumn.filter(selectable).map((c) => c.id);
  const range = mode === 'range' ? rangeIds(anchor, card.id, column) : [card.id];
  return {
    selection: range.length > 1 ? addRange(selection, range) : toggle(selection, card.id),
    anchor: card.id,
  };
}

/** «Выбрать все» колонки: добавляет всё, что она показывает и можно выбрать. */
export function pickAllIn(
  selection: Selection,
  column: BoardCard['column'],
  shown: readonly BoardCard[],
): Selection {
  const inColumn = cardsByColumn(shown)[column];
  return addRange(
    selection,
    inColumn.filter(selectable).map((c) => c.id),
  );
}
