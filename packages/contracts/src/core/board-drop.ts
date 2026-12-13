import type { BoardCard, BoardColumn, BoardMoveTo } from './board.ts';

/**
 * Куда на доске можно бросить карточку (P258). Правило ходов живёт в ОДНОМ месте — ядро
 * (`conductor/board/moves.ts` `ALLOWED`), и его итог уже лежит на каждой карточке (`card.moves`).
 * Здесь только карта «колонка → ход»: панель судит бросок пересечением `card.moves` с этой картой и
 * своей копии правила не держит. Зелёный бросок ядро не отклонит — кроме гонки с проводником между
 * перечиткой доски и броском (тогда 409 и немедленная перечитка).
 *
 * Принимают только «Входящие» и «Очередь». Остальные колонки ведёт журнал задачи; «Работа» и
 * «Отклонить» — явные действия: бросок на «Работу» положил бы карточку в «Очередь», а это обман.
 * Бросок в ту же колонку — смена порядка (`before`), если ядро разрешает ход в неё же.
 */
export const BOARD_DROP_MOVES: Readonly<Partial<Record<BoardColumn, BoardMoveTo>>> = Object.freeze({
  inbox: 'inbox',
  queue: 'queue',
});

/** Ход, которым колонка принимает брошенную карточку; `null` — колонка броска не принимает. */
export function dropMoveOf(column: BoardColumn): BoardMoveTo | null {
  return BOARD_DROP_MOVES[column] ?? null;
}

/**
 * Решение колонки о броске: `accept` — КАЖДУЮ тянутую карточку ядро пускает сюда; `refuse` — колонка
 * не принимает вовсе или хоть одна карточка сюда не ходит (частичный выбор — красный, иначе зелёный
 * бросок получил бы отказ); `none` — ничего не тянут.
 */
export type DropVerdict = 'accept' | 'refuse' | 'none';

export function dropVerdictOf(
  cards: readonly Pick<BoardCard, 'moves'>[],
  column: BoardColumn,
): DropVerdict {
  if (cards.length === 0) return 'none';
  const move = dropMoveOf(column);
  if (move === null) return 'refuse';
  return cards.every((card) => card.moves.includes(move)) ? 'accept' : 'refuse';
}

/** Сколько тянутых карточек сюда не ходит: колонка без хода — все. Для подписи «2 из 5 сюда не ходят». */
export function dropBlockedCount(
  cards: readonly Pick<BoardCard, 'moves'>[],
  column: BoardColumn,
): number {
  const move = dropMoveOf(column);
  if (move === null) return cards.length;
  return cards.filter((card) => !card.moves.includes(move)).length;
}
