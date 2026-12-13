import { boardTicketSchema, clampTicket } from '@agentdeck/contracts/core/board';
import type { InboxSource } from '@agentdeck/contracts/core/inbox';
import type { TrackerIssue } from '@agentdeck/trackers/jira.types';
import { describe, expect, it } from 'vitest';
import { gitlabInboxMr, gitlabIssue } from '../../adapters/forge/gitlab-map.ts';
import { forgeIssueRead, forgeMrRead, jiraRead } from './poller.ts';
import { sameTicket, ticketOf } from './ticket.ts';

/**
 * Категория статуса и время правки тикета на записи доски (план board-ux A3): Jira отдаёт обе
 * величины сама (`statusCategory.key`, `updated` с `+0000`), GitLab — состояние открыта/закрыта и
 * `updated_at`; MR во «Входящих» — работа в процессе. Время приводится к ISO UTC, мусор выбрасывается,
 * а не валит строгий разбор; смена времени правки — новая карточка (тихое обновление, A2).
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
  key: 'PROJ-7',
  summary: 'Фильтр по дате сбрасывается',
  status: 'В работе',
  statusCategory: 'indeterminate',
  type: 'Bug',
  url: 'https://tracker.example.com/browse/PROJ-7',
  updatedAt: '2026-12-10T09:15:00.000+0000',
  ...over,
});

const glIssue = (over: Record<string, unknown> = {}) => ({
  iid: 12,
  title: 'Список заказов грузится дважды',
  web_url: 'https://forge.example.com/group/app/-/issues/12',
  references: { full: 'group/app#12' },
  labels: [],
  state: 'opened',
  updated_at: '2026-12-11T10:00:00.000Z',
  ...over,
});

describe('ticket status category and updatedAt, board-ux A3', () => {
  it('clampTicket: Jira +0000 becomes ISO UTC; junk time and unknown category are dropped, not refused', () => {
    const t = clampTicket({ updatedAt: '2026-12-10T09:15:00.000+0000', statusCategory: 'done' });
    expect(t.updatedAt).toBe('2026-12-10T09:15:00.000Z');
    expect(t.statusCategory).toBe('done');
    const junk = clampTicket({ updatedAt: 'вчера', statusCategory: 'Done!' });
    expect(junk).toEqual({ assignees: [], labels: [], components: [] });
    expect(boardTicketSchema.safeParse(t).success).toBe(true);
    expect(clampTicket({ updatedAt: 42 }).updatedAt).toBeUndefined();
  });

  it('the strict schema refuses a non-ISO time and a foreign category', () => {
    const base = { assignees: [], labels: [], components: [] };
    expect(boardTicketSchema.safeParse({ ...base, updatedAt: '10.12.2026' }).success).toBe(false);
    expect(boardTicketSchema.safeParse({ ...base, statusCategory: 'blocked' }).success).toBe(false);
  });

  it('Jira: the item and the board ticket carry the category and the ISO time', () => {
    const read = jiraRead(JIRA, issue())!;
    expect(read.item.statusCategory).toBe('indeterminate');
    expect(read.item.updatedAt).toBe('2026-12-10T09:15:00.000Z');
    const ticket = ticketOf(read)!;
    expect(ticket.statusCategory).toBe('indeterminate');
    expect(ticket.updatedAt).toBe('2026-12-10T09:15:00.000Z');
  });

  it('the time and the category stay out of the digest: an edit time alone is not «ticket changed»', () => {
    const a = jiraRead(JIRA, issue())!;
    const b = jiraRead(
      JIRA,
      issue({ updatedAt: '2026-12-12T08:00:00.000+0000', statusCategory: 'done' }),
    )!;
    expect(a.item.digest).toBe(b.item.digest);
    expect(sameTicket(ticketOf(a), ticketOf(b))).toBe(false);
  });

  it('GitLab issue: opened → new, closed → done, updated_at kept', () => {
    const open = forgeIssueRead(GITLAB, gitlabIssue(glIssue())!)!;
    expect(ticketOf(open)?.statusCategory).toBe('new');
    expect(ticketOf(open)?.updatedAt).toBe('2026-12-11T10:00:00.000Z');
    const closed = forgeIssueRead(GITLAB, gitlabIssue(glIssue({ state: 'closed' }))!)!;
    expect(ticketOf(closed)?.statusCategory).toBe('done');
    const unknown = forgeIssueRead(GITLAB, gitlabIssue(glIssue({ state: 'locked' }))!)!;
    expect(ticketOf(unknown)?.statusCategory).toBeUndefined();
  });

  it('GitLab MR in the inbox is in progress; its updated_at reaches the ticket', () => {
    const mr = gitlabInboxMr({
      iid: 51,
      title: 'Draft: Ревью формы входа',
      web_url: 'https://forge.example.com/group/app/-/merge_requests/51',
      references: { full: 'group/app!51' },
      labels: [],
      updated_at: '2026-12-09T07:30:00Z',
    })!;
    const read = forgeMrRead(GITLAB, mr, 'review-mr')!;
    expect(ticketOf(read)?.statusCategory).toBe('indeterminate');
    expect(ticketOf(read)?.updatedAt).toBe('2026-12-09T07:30:00.000Z');
  });
});
