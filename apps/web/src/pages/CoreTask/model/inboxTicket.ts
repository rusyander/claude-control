/**
 * Карточка «Входящих» глазами человека (A4): чьё, какая область, какие метки различают тикеты.
 * Чистые функции над ответом доски и разделом `inbox` настройки — без запросов и без языка.
 * Классы меток, области и счёт «Входящих» — в контрактах (`core/board-filter`), здесь вид карточки.
 */
import type { BoardCard } from '@agentdeck/contracts/core/board';
import {
  areasOf,
  boardProjectOf,
  boardSystemOf,
  labelClassesOf,
  modalPriorityOf,
} from '@agentdeck/contracts/core/board-filter';
import type { InboxSource } from '@agentdeck/contracts/core/inbox';
import {
  CARD_LABELS_SHOWN,
  type AreaId,
  type AreaValue,
  type InboxTicketContext,
  type TicketView,
} from './inboxTicket.types';

export {
  AREA_WORDS,
  COMMON_MIN_CARDS,
  COMMON_SHARE,
  areasOf,
  labelClassesOf,
  modalPriorityOf,
} from '@agentdeck/contracts/core/board-filter';

/** Контекст без «Входящих» (закрытые, окно вне доски): все метки видны, приоритет пишется. */
export const NO_TICKET_CONTEXT: InboxTicketContext = {
  classes: new Map(),
  modalPriority: null,
};

export function inboxTicketContextOf(
  inboxCards: readonly BoardCard[],
  sources: readonly InboxSource[],
): InboxTicketContext {
  return {
    classes: labelClassesOf(inboxCards, sources),
    modalPriority: modalPriorityOf(inboxCards),
  };
}

/** Всё, что карточка и окно показывают о тикете. Нет блока — `null` (карточка как раньше). */
export function ticketView(
  card: Pick<BoardCard, 'ticket' | 'source'>,
  ctx: InboxTicketContext,
): TicketView | null {
  const ticket = card.ticket;
  if (!ticket) return null;
  const shown: string[] = [];
  const hidden: TicketView['hidden'] = [];
  for (const label of ticket.labels) {
    const cls = ctx.classes.get(label) ?? 'shown';
    if (cls === 'shown') shown.push(label);
    else hidden.push({ label, cls });
  }
  const meta = [card.source?.key, ticket.type, ticket.status].filter((s): s is string => !!s);
  if (ticket.priority && ticket.priority !== ctx.modalPriority) meta.push(ticket.priority);
  return {
    meta,
    assignee: ticket.assignees[0] ?? null,
    moreAssignees: Math.max(ticket.assignees.length - 1, 0),
    author: ticket.author ?? null,
    areas: areasOf(ticket, ctx.classes),
    shown,
    hidden,
    extraCount: Math.max(shown.length - CARD_LABELS_SHOWN, 0),
  };
}

/**
 * Значок источника на карточке: система и проект («Jira · PROJ», «GitLab · group/app»). У записи без
 * проекта (ручная, чат, тесты, Telegram) — `null`: карточка пишет прежнее слово вида источника.
 */
export function sourceChipOf(
  source: BoardCard['source'],
): { system: 'jira' | 'gitlab'; project: string } | null {
  const system = boardSystemOf(source);
  const project = boardProjectOf(source);
  if (!project || (system !== 'jira' && system !== 'gitlab')) return null;
  return { system, project };
}

/** Подпись области: словарь — через переводчик, своё имя — как есть. */
export function areaLabel(area: AreaValue, name: (id: AreaId) => string): string {
  return area.startsWith('c:') ? area.slice(2) : name(area as AreaId);
}
