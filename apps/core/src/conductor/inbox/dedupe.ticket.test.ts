import { boardEntrySchema } from '@agentdeck/contracts/core/board';
import type { InboxItem, InboxSource } from '@agentdeck/contracts/core/inbox';
import type { TrackerIssue } from '@agentdeck/trackers/jira.types';
import { describe, expect, it } from 'vitest';
import { newId } from '../../lib/ids/uuidv7.ts';
import { entryCard } from '../board/stage.ts';
import type { BoardFile } from '../board/store.types.ts';
import { applyIntake, withDigest } from './dedupe.ts';
import { draftOf } from './kind.ts';
import { jiraRead } from './poller.ts';
import { sameTicket, ticketOf } from './ticket.ts';

/**
 * Свойства тикета на записи доски (A1, A2): исполнитель, автор, компоненты, статус лежат на записи
 * для фильтра и карточки панели; их смена обновляет запись тихо — без пометки «тикет изменён»,
 * без смены причины, отпечатка и состояния, и только пока запись ждёт человека.
 */

const JIRA: Extract<InboxSource, { system: 'jira' }> = {
  id: 'jira-main',
  system: 'jira',
  enabled: true,
  repos: {},
  jira: { labels: [], assignedToMe: true },
};

const GITLAB: Extract<InboxSource, { system: 'gitlab' }> = {
  id: 'gitlab-main',
  system: 'gitlab',
  enabled: true,
  repos: {},
  gitlab: {
    issues: { labels: [], assignedToMe: true },
    reviewerMrs: true,
    ownMrsWithThreads: false,
  },
};

const issue = (over: Partial<TrackerIssue> = {}): TrackerIssue => ({
  key: 'PROJ-1',
  summary: 'Кнопка экспорта не реагирует',
  status: 'To Do',
  type: 'Ошибка',
  url: 'https://tracker.example.com/browse/PROJ-1',
  description: 'Шаги: открыть список',
  labels: ['frontend', 'regress-run-07'],
  priority: 'Medium',
  assignee: 'Анна Петрова',
  author: 'Мария Орлова',
  components: ['Платежи'],
  ...over,
});

const draft = (over: Partial<TrackerIssue> = {}, at = 1) =>
  withDigest(draftOf(JIRA, jiraRead(JIRA, issue(over))!, at));
const emptyFile = (): BoardFile => ({ v: 1, entries: [], moves: [] });
const ctx = { at: 1, stop: 'mr' as const, newId, queueBy: null };

describe('inbox ticket facts on the board entry (A1, A2)', () => {
  it('a new Jira entry stores the ticket: assignee, author, labels, components, status, priority, type', () => {
    const file = emptyFile();
    applyIntake(file, [draft()], ctx);
    const entry = file.entries[0]!;
    expect(entry.ticket).toEqual({
      assignees: ['Анна Петрова'],
      author: 'Мария Орлова',
      labels: ['frontend', 'regress-run-07'],
      components: ['Платежи'],
      status: 'To Do',
      priority: 'Medium',
      type: 'Ошибка',
    });
    expect(boardEntrySchema.safeParse(entry).success).toBe(true);
  });

  it('an assignee or status change refreshes the ticket quietly: reason, digest and state stay', () => {
    const file = emptyFile();
    applyIntake(file, [draft()], ctx);
    const entry = file.entries[0]!;
    const before = { reason: entry.reason, digest: entry.digest, state: entry.state };
    const r = applyIntake(file, [draft({ assignee: 'Иван Смирнов', status: 'Review' }, 2)], ctx);
    expect(r.refreshed).toEqual([entry.entryId]);
    expect(r.marked).toEqual([]);
    expect(entry.ticket).toMatchObject({ assignees: ['Иван Смирнов'], status: 'Review' });
    expect({ reason: entry.reason, digest: entry.digest, state: entry.state }).toEqual(before);
    // Тот же тикет ещё раз — нечего обновлять, писать нечего.
    const again = applyIntake(file, [draft({ assignee: 'Иван Смирнов', status: 'Review' })], ctx);
    expect(again.refreshed).toEqual([]);
  });

  it('a queued entry is refreshed too; a removed assignee drops it from the ticket', () => {
    const file = emptyFile();
    applyIntake(file, [draft()], ctx);
    const entry = file.entries[0]!;
    entry.state = 'queued';
    const r = applyIntake(file, [draft({ assignee: undefined })], ctx);
    expect(r.refreshed).toEqual([entry.entryId]);
    expect(entry.ticket?.assignees).toEqual([]);
  });

  it('a started or rejected entry keeps the ticket it had', () => {
    for (const state of ['started', 'rejected'] as const) {
      const file = emptyFile();
      applyIntake(file, [draft()], ctx);
      const entry = file.entries[0]!;
      entry.state = state;
      const r = applyIntake(file, [draft({ assignee: 'Олег Ким' })], ctx);
      expect(r.refreshed).toEqual([]);
      expect(entry.ticket?.assignees).toEqual(['Анна Петрова']);
    }
  });

  it('creating from search never rewrites the ticket of an entry already on the board', () => {
    const file = emptyFile();
    applyIntake(file, [draft()], ctx);
    const r = applyIntake(file, [draft({ assignee: 'Олег Ким' })], {
      ...ctx,
      refreshTickets: false,
    });
    expect(r.refreshed).toEqual([]);
    expect(file.entries[0]!.ticket?.assignees).toEqual(['Анна Петрова']);
  });

  it('a review MR entry keeps its labels and people in the ticket', () => {
    const item: InboxItem = {
      sourceId: GITLAB.id,
      system: 'gitlab',
      key: 'group/app!51',
      kind: 'review-mr',
      title: 'Экспорт списка',
      url: 'https://forge.example.com/group/app/-/merge_requests/51',
      labels: ['area::frontend', 'found-in-review'],
      assignees: ['Олег Ким'],
      author: 'Иван Смирнов',
      digest: 'b'.repeat(64),
      related: { links: [], paths: [] },
    };
    const file = emptyFile();
    applyIntake(file, [withDigest(draftOf(GITLAB, { item, body: '' }, 1))], ctx);
    expect(file.entries[0]!.ticket).toEqual({
      assignees: ['Олег Ким'],
      author: 'Иван Смирнов',
      labels: ['area::frontend', 'found-in-review'],
      components: [],
    });
  });

  it('the board card exposes the ticket; an entry without one has no ticket key', () => {
    const file = emptyFile();
    applyIntake(file, [draft()], ctx);
    expect(entryCard(file.entries[0]!)?.ticket?.assignees).toEqual(['Анна Петрова']);
    delete file.entries[0]!.ticket;
    expect(entryCard(file.entries[0]!)).not.toHaveProperty('ticket');
  });

  it('a 300-char label and 11 people never refuse the ticket: clamped before the strict parse', () => {
    const read = jiraRead(JIRA, issue({ labels: ['x'.repeat(300)], components: ['  '] }))!;
    expect(read).not.toBeNull();
    const ticket = ticketOf(read)!;
    expect(ticket.labels).toEqual(['x'.repeat(200)]);
    expect(ticket.components).toEqual([]);
  });

  it('sameTicket ignores the order of lists and sees every scalar', () => {
    const a = ticketOf(jiraRead(JIRA, issue({ labels: ['a', 'b'] }))!);
    const b = ticketOf(jiraRead(JIRA, issue({ labels: ['b', 'a'] }))!);
    expect(sameTicket(a, b)).toBe(true);
    expect(sameTicket(a, ticketOf(jiraRead(JIRA, issue({ priority: 'High' }))!))).toBe(false);
    expect(sameTicket(undefined, undefined)).toBe(true);
    expect(sameTicket(a, undefined)).toBe(false);
  });
});
