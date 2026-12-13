import type { AreaValue, LabelClass } from '@agentdeck/contracts/core/board-filter';

/** Классы меток, области и контекст «Входящих» — в контрактах (`core/board-filter`). */
export type {
  AreaId,
  AreaValue,
  InboxTicketContext,
  LabelClass,
} from '@agentdeck/contracts/core/board-filter';

/** Сколько видимых меток карточка показывает, остальное — «+N». */
export const CARD_LABELS_SHOWN = 3;

export interface TicketView {
  /** Строка над названием: ключ, тип, статус, приоритет (если не типичный). */
  meta: string[];
  assignee: string | null;
  /** Исполнителей больше одного — сколько ещё. */
  moreAssignees: number;
  author: string | null;
  areas: AreaValue[];
  /** Видимые метки (класс `shown`) по порядку тикета. */
  shown: string[];
  /** Скрытые с карточки метки с причиной — окно показывает их приглушённо. */
  hidden: { label: string; cls: Exclude<LabelClass, 'shown'> }[];
  /** Видимых меток сверх показанных на карточке. */
  extraCount: number;
}
