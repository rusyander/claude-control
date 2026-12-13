import {
  clampTicket,
  type BoardTicket,
  type BoardTicketInput,
} from '@agentdeck/contracts/core/board';
import type { InboxItem } from '@agentdeck/contracts/core/inbox';
import type { InboxRead } from './inbox.types.ts';

/**
 * Свойства тикета на записи доски (исполнитель, автор, метки, компоненты, статус, приоритет, тип):
 * то, по чему человек разбирает «Входящие», — фильтр и карточка панели. Это факты для глаз, не
 * для решения: в отпечаток тикета они не входят (смена исполнителя или статуса не помечает «тикет
 * изменён» и не трогает очередь), пресет и запуск из них не выводятся (P133).
 *
 * Обрезка идёт ДО строгого разбора (`clampTicket`): 11-й исполнитель или метка в 300 знаков
 * отказали бы всю строку, а с ней весь круг приёма источника.
 */

type ItemPeople = Pick<
  InboxItem,
  'assignees' | 'author' | 'components' | 'status' | 'priority' | 'statusCategory' | 'updatedAt'
>;

/**
 * Плоские поля строки входящих из сырых свойств тикета — уже обрезанные под схему строки; пустое
 * не пишется (строка без людей выглядит как до этого блока).
 */
export function itemPeople(raw: BoardTicketInput): ItemPeople {
  const t = clampTicket(raw);
  return {
    ...(t.assignees.length > 0 ? { assignees: t.assignees } : {}),
    ...(t.author ? { author: t.author } : {}),
    ...(t.components.length > 0 ? { components: t.components } : {}),
    ...(t.status ? { status: t.status } : {}),
    ...(t.priority ? { priority: t.priority } : {}),
    ...(t.statusCategory ? { statusCategory: t.statusCategory } : {}),
    ...(t.updatedAt ? { updatedAt: t.updatedAt } : {}),
  };
}

/**
 * Блок свойств для записи доски из прочитанного тикета. Статус и приоритет — со строки, иначе из
 * полей снимка. Пусто во всём — `undefined`: записи без блока панель показывает как раньше.
 */
export function ticketOf(read: InboxRead): BoardTicket | undefined {
  const { item, fields } = read;
  const ticket = clampTicket({
    assignees: item.assignees,
    author: item.author,
    labels: item.labels,
    components: item.components,
    status: item.status ?? fields?.status,
    priority: item.priority ?? fields?.priority,
    type: item.type,
    statusCategory: item.statusCategory,
    updatedAt: item.updatedAt,
  });
  const empty =
    ticket.assignees.length === 0 &&
    ticket.labels.length === 0 &&
    ticket.components.length === 0 &&
    !ticket.author &&
    !ticket.status &&
    !ticket.priority &&
    !ticket.type &&
    !ticket.statusCategory &&
    !ticket.updatedAt;
  return empty ? undefined : ticket;
}

const sorted = (list: readonly string[] | undefined): string =>
  JSON.stringify([...(list ?? [])].sort());

/** Тот же блок свойств? Порядок в списках не значим: трекер вправе вернуть их иначе. */
export function sameTicket(a: BoardTicket | undefined, b: BoardTicket | undefined): boolean {
  if (!a || !b) return a === b;
  return (
    sorted(a.assignees) === sorted(b.assignees) &&
    sorted(a.labels) === sorted(b.labels) &&
    sorted(a.components) === sorted(b.components) &&
    a.author === b.author &&
    a.status === b.status &&
    a.priority === b.priority &&
    a.type === b.type &&
    a.statusCategory === b.statusCategory &&
    a.updatedAt === b.updatedAt
  );
}
