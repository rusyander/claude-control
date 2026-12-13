import {
  BOARD_TICKET_LIMITS,
  boardEntrySchema,
  boardTicketSchema,
  clampTicket,
} from '@agentdeck/contracts/core/board';
import {
  INBOX_CHANGED_REASON,
  INBOX_NO_REPO_PREFIX,
  inboxItemSchema,
} from '@agentdeck/contracts/core/inbox';
import { describe, expect, it } from 'vitest';

/**
 * Блок свойств тикета на записи доски (исполнитель, автор, метки, компоненты, статус): строгая
 * схема, необязательный блок (старые записи на диске без него читаются), обрезка ДО разбора —
 * значение за пределом не отказывает весь круг приёма входящих.
 */

const ENTRY = {
  entryId: '01930000-0000-7000-8000-000000001000',
  state: 'inbox',
  rank: 1,
  stop: 'mr',
  preset: 'bug-fix',
  source: {
    kind: 'tracker',
    system: 'jira',
    key: 'PROJ-1',
    url: 'https://tracker.example.com/browse/PROJ-1',
    title: 'Кнопка не реагирует',
  },
  launch: { kind: 'fields', fields: { title: 'Кнопка не реагирует', request: 'x' } },
  createdAt: 1,
};

const TICKET = {
  assignees: ['Анна Петрова'],
  author: 'Мария Орлова',
  labels: ['frontend', 'regress-run-07'],
  components: ['Платежи'],
  status: 'Review',
  priority: 'Medium',
  type: 'Ошибка',
};

describe('board ticket contracts: the ticket block on a board entry', () => {
  it('an entry without a ticket (already on disk) still parses', () => {
    expect(boardEntrySchema.safeParse(ENTRY).success).toBe(true);
  });

  it('an entry with a full ticket parses; an unknown key inside the ticket is refused', () => {
    expect(boardEntrySchema.safeParse({ ...ENTRY, ticket: TICKET }).success).toBe(true);
    expect(
      boardEntrySchema.safeParse({ ...ENTRY, ticket: { ...TICKET, reporter: 'x' } }).success,
    ).toBe(false);
    expect(boardTicketSchema.safeParse({ ...TICKET, assignees: [''] }).success).toBe(false);
  });

  it('clampTicket cuts 11 assignees to 10, trims a 300-char label to 200, drops blanks and repeats', () => {
    const raw = {
      assignees: Array.from({ length: 11 }, (_, i) => `Человек ${i}`),
      labels: ['x'.repeat(300), '  ', 'frontend', 'frontend', 42],
      components: undefined,
      author: '   ',
      status: ' Review ',
    };
    const ticket = clampTicket(raw);
    expect(ticket.assignees).toHaveLength(BOARD_TICKET_LIMITS.assignees);
    expect(ticket.labels).toEqual(['x'.repeat(200), 'frontend']);
    expect(ticket.components).toEqual([]);
    expect(ticket).not.toHaveProperty('author');
    expect(ticket.status).toBe('Review');
    expect(boardTicketSchema.safeParse(ticket).success).toBe(true);
    expect(boardTicketSchema.safeParse({ ...ticket, assignees: raw.assignees }).success).toBe(
      false,
    );
  });

  it('an inbox item carries the people and state flat; their limits are judged too', () => {
    const item = {
      sourceId: 'jira',
      system: 'jira',
      key: 'PROJ-1',
      kind: 'issue',
      title: 'Кнопка не реагирует',
      url: 'https://tracker.example.com/browse/PROJ-1',
      labels: [],
      digest: 'a'.repeat(64),
      related: { links: [], paths: [] },
    };
    expect(inboxItemSchema.safeParse(item).success).toBe(true);
    const full = {
      ...item,
      assignees: ['Анна Петрова'],
      author: 'Мария Орлова',
      components: ['Платежи'],
      status: 'Review',
      priority: 'High',
    };
    expect(inboxItemSchema.safeParse(full).success).toBe(true);
    expect(
      inboxItemSchema.safeParse({ ...full, assignees: Array.from({ length: 11 }, () => 'a') })
        .success,
    ).toBe(false);
  });

  it('the reason prefixes the panel matches are the strings the core writes', () => {
    expect(INBOX_NO_REPO_PREFIX).toBe('no local repository for ');
    expect(INBOX_CHANGED_REASON).toBe('ticket changed at the source: snapshot refreshed');
  });
});
