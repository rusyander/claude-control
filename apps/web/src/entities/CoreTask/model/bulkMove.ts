import type { BoardCard } from '@agentdeck/contracts/core/board';
import { STAGE_COLUMNS, cardsByColumn } from './board';
import { newUuidv7 } from './command';

/** Куда двигают выбранные карточки разом; остальные ходы доски — по одной карточке в её окне. */
export type BulkTarget = 'queue' | 'work' | 'inbox' | 'rejected';

/** Массовый ход: перенос в колонку или «Сделать группой» (`group`, P231). */
export type BulkMoveTo = BulkTarget | 'group';

/** Порядок кнопок: вперёд по доске, затем назад, отклонение — последним (как в окне карточки). */
export const BULK_TARGETS: readonly BulkTarget[] = ['work', 'queue', 'inbox', 'rejected'];

/** Одна карточка плана и ключ повтора её хода. */
export interface BulkItem {
  card: BoardCard;
  cmdId: string;
}

/** Что уйдёт ядру: ходы по порядку и карточки, которым этого хода ядро не разрешило. */
export interface BulkPlan {
  to: BulkMoveTo;
  items: BulkItem[];
  skipped: BoardCard[];
  /**
   * Только у `group`: запись, к которой присоединяют остальные. Каждый ход плана — `group` этой записи
   * с одной карточкой плана: номер группы остаётся её, а отказ одной карточки не трогает другие.
   */
  anchor?: BoardCard;
}

/** Порядок показа: колонки слева направо, внутри колонки — как их держит доска. */
export function inDisplayOrder(cards: readonly BoardCard[]): BoardCard[] {
  const byColumn = cardsByColumn(cards);
  return STAGE_COLUMNS.flatMap((column) => byColumn[column]);
}

/**
 * Сделает ли карточка этот ход: ядро его разрешило и карточка не стоит в этой колонке уже. Ход
 * «в очередь» из очереди и «во входящие» из входящих ядро разрешает — это перестановка в колонке,
 * но массовым ходом она ничего не двигает и занимала бы очередь запросов зря.
 */
export function canBulk(card: Pick<BoardCard, 'moves' | 'column'>, to: BulkTarget): boolean {
  return card.moves.includes(to) && card.column !== to;
}

/** Сколько из карточек сделает этот ход. */
export function movableCount(cards: readonly BoardCard[], to: BulkTarget): number {
  return cards.filter((c) => canBulk(c, to)).length;
}

/**
 * План массового хода: каждой карточке свой ключ повтора, ход — тем, кому ядро его разрешило, по
 * порядку показа. В «Работу» ход ставит карточку в голову колонки, поэтому порядок обратный:
 * первая из показанных оказывается наверху. Остальным карточкам хода нет — они в `skipped`.
 */
export function planBulk(
  cards: readonly BoardCard[],
  to: BulkTarget,
  newId: () => string = newUuidv7,
): BulkPlan {
  const ordered = inDisplayOrder(cards);
  const movable = ordered.filter((c) => canBulk(c, to));
  const skipped = ordered.filter((c) => !canBulk(c, to));
  const sequence = to === 'work' ? [...movable].reverse() : movable;
  return { to, items: sequence.map((card) => ({ card, cmdId: newId() })), skipped };
}

/**
 * План «Сделать группой»: `anchor` и карточки `others` по порядку показа; каждой свой ключ повтора.
 * Первый принятый ход заводит номер группы у `anchor`, остальные присоединяют к нему.
 */
export function planGroup(
  anchor: BoardCard,
  others: readonly BoardCard[],
  newId: () => string = newUuidv7,
): BulkPlan {
  return {
    to: 'group',
    anchor,
    items: others.map((card) => ({ card, cmdId: newId() })),
    skipped: [],
  };
}

/** Чем кончился ход одной карточки. `stopped` — до неё очередь не дошла. */
export type BulkOutcome = 'moved' | 'refused' | 'noAnswer' | 'stopped';

export interface BulkResult {
  item: BulkItem;
  outcome: BulkOutcome;
  /** Ошибка запроса для `refused` и `noAnswer`: причину для человека строит страница. */
  error?: unknown;
}

/**
 * План повтора: что не сдвинулось. Карточка, которой ядро отказало, получает новый ключ — её ход
 * решали заново; та, до которой не дошли или ответа не было, идёт со старым, чтобы ядро узнало
 * уже принятый ход, а не сделало второй.
 */
export function retryPlan(
  plan: Pick<BulkPlan, 'to' | 'anchor'>,
  results: readonly BulkResult[],
  newId: () => string = newUuidv7,
): BulkPlan {
  const items = results
    .filter((r) => r.outcome !== 'moved')
    .map((r) => (r.outcome === 'refused' ? { card: r.item.card, cmdId: newId() } : r.item));
  return { to: plan.to, items, skipped: [], ...(plan.anchor ? { anchor: plan.anchor } : {}) };
}

/** Итог прогона по исходам: сколько сдвинулось, отказано и осталось (остановка или нет ответа ядра). */
export function tallyOf(results: readonly BulkResult[]): {
  moved: number;
  refused: number;
  rest: number;
} {
  let moved = 0;
  let refused = 0;
  let rest = 0;
  for (const r of results) {
    if (r.outcome === 'moved') moved += 1;
    else if (r.outcome === 'refused') refused += 1;
    else rest += 1;
  }
  return { moved, refused, rest };
}
