import { BOARD_DEFAULTS, type ConfigView } from '@agentdeck/contracts/core/config';
import type { InboxSource } from '@agentdeck/contracts/core/inbox';
import type { TrackerIssue } from '@agentdeck/trackers/jira.types';
import { describe, expect, it } from 'vitest';
import type { CoreTracker, TrackerSearchFact } from '../../adapters/tracker/tracker.types.ts';
import { tempDir } from '../../journal/__fixtures__/journal-harness.ts';
import { createBoardPort } from '../board/board.ts';
import { createBoardStore } from '../board/store.ts';
import { applyIntake, withDigest } from './dedupe.ts';
import { draftOf } from './kind.ts';
import { createInboxPoller, jiraRead } from './poller.ts';
import { createTicketRefresh, TICKET_REFRESH } from './ticket-refresh.ts';

/**
 * Дочитка свойств тикетов вне сотни опроса (A3): пачки `key in (…)` до 50, до 4 запросов за круг,
 * запись не чаще раза в 6 часов, отказ 400 делит пачку пополам, одиночный плохой ключ ждёт сутки,
 * `Retry-After` держит источник. Доска — настоящая (хранилище во временном каталоге), трекер —
 * подмена на границе сети: он разбирает JQL ровно так, как его строит дочитка.
 */

const HOUR = 3_600_000;

const JIRA: Extract<InboxSource, { system: 'jira' }> = {
  id: 'jira-main',
  system: 'jira',
  enabled: true,
  repos: {},
  jira: { labels: [], assignedToMe: true },
};

const issue = (n: number, over: Partial<TrackerIssue> = {}): TrackerIssue => ({
  key: `PROJ-${n}`,
  summary: `Тикет ${n}`,
  status: 'To Do',
  type: 'Ошибка',
  url: `https://tracker.example.com/browse/PROJ-${n}`,
  labels: ['frontend'],
  priority: 'Medium',
  assignee: 'Анна Петрова',
  ...over,
});

function world(count: number) {
  let clock = 1_000;
  const store = createBoardStore({ root: tempDir('ticket-refresh-') });
  const board = createBoardPort({
    store,
    tasks: { states: () => ({ states: [] }) } as never,
    section: () => BOARD_DEFAULTS,
    now: () => clock,
    onWrite: () => undefined,
  });
  const drafts = Array.from({ length: count }, (_, i) =>
    withDigest(draftOf(JIRA, jiraRead(JIRA, issue(i + 1))!, clock)),
  );
  board.intake!(null, (file, ctx) => ({
    write: true,
    value: applyIntake(file, drafts, { ...ctx, queueBy: null }),
  }));
  /** Трекер: тикеты сейчас — у всех новый исполнитель; `missing` — ключи, которых больше нет. */
  const tracker = {
    calls: [] as string[][],
    missing: new Set<string>(),
    retryAfterMs: 0,
    assignee: 'Иван Смирнов',
  };
  const port: CoreTracker = {
    system: 'jira',
    async search(q): Promise<TrackerSearchFact> {
      const keys = [...q.jql.matchAll(/"([A-Z][A-Z0-9_]*-\d+)"/g)].map((m) => m[1]!);
      expect(q.jql).toMatch(/^key in \(/);
      expect(keys.length).toBeLessThanOrEqual(q.limit ?? 0);
      tracker.calls.push(keys);
      if (tracker.retryAfterMs > 0)
        return {
          unknown: 'jira search: rate-limited (http 429)',
          retryAfterMs: tracker.retryAfterMs,
        };
      const bad = keys.find((k) => tracker.missing.has(k));
      if (bad) return { unknown: 'jira search: bad-request (http 400)', status: 400 };
      const issues = keys.map((k) => issue(Number(k.slice(5)), { assignee: tracker.assignee }));
      return { value: { issues, truncated: false } };
    },
    boardFilter: async () => ({ unknown: 'none' }),
    comment: async () => ({ value: true }),
  };
  const notes: string[] = [];
  const refresh = createTicketRefresh({
    now: () => clock,
    note: (m) => notes.push(m),
    read: jiraRead,
  });
  const assignees = () =>
    new Map(
      board.intake!<[string, string][]>(null, (file) => ({
        write: false,
        value: file.entries.map((e) => [e.source.key!, e.ticket?.assignees[0] ?? '']),
      })).map(([k, a]) => [k, a]),
    );
  return {
    board,
    port,
    tracker,
    notes,
    assignees,
    round: (seen: string[] = []) => refresh.round(JIRA, () => ({ port }), board, new Set(seen)),
    tick: (ms: number) => {
      clock += ms;
    },
  };
}

describe('inbox ticket backfill (A3)', () => {
  it('120 stale entries take 3 calls of at most 50 keys and every ticket is refreshed', async () => {
    const w = world(120);
    const r = await w.round();
    expect(w.tracker.calls.map((c) => c.length)).toEqual([50, 50, 20]);
    expect(r).toMatchObject({ refreshed: 120, asked: 120 });
    expect(new Set(w.assignees().values())).toEqual(new Set(['Иван Смирнов']));
  });

  it('at most 4 calls per round: 260 entries leave 60 for the next round', async () => {
    const w = world(260);
    await w.round();
    expect(w.tracker.calls).toHaveLength(TICKET_REFRESH.callsPerRound);
    await w.round();
    expect(w.tracker.calls.slice(4).map((c) => c.length)).toEqual([50, 10]);
  });

  it('keys the poll already read this round are skipped; the 6 h TTL suppresses a second round', async () => {
    const w = world(10);
    await w.round(['PROJ-1', 'PROJ-2']);
    expect(w.tracker.calls).toEqual([
      ['PROJ-3', 'PROJ-4', 'PROJ-5', 'PROJ-6', 'PROJ-7', 'PROJ-8', 'PROJ-9', 'PROJ-10'],
    ]);
    w.tick(HOUR);
    const again = await w.round(['PROJ-1', 'PROJ-2']);
    expect(again).toEqual({ refreshed: 0, asked: 0 });
    expect(w.tracker.calls).toHaveLength(1);
    w.tick(6 * HOUR);
    await w.round(['PROJ-1', 'PROJ-2']);
    expect(w.tracker.calls).toHaveLength(2);
  });

  it('a 400 on 50 keys gives batches of 25 on the next round', async () => {
    const w = world(50);
    w.tracker.missing.add('PROJ-7');
    const first = await w.round();
    expect(first.refreshed).toBe(0);
    expect(w.tracker.calls.map((c) => c.length)).toEqual([50]);
    await w.round();
    expect(w.tracker.calls.slice(1).map((c) => c.length)).toEqual([25, 25]);
    // Половина без плохого ключа прочитана и обновлена.
    expect(w.assignees().get('PROJ-30')).toBe('Иван Смирнов');
    expect(w.assignees().get('PROJ-7')).toBe('Анна Петрова');
  });

  it('a single bad key is held 24 h while every other key refreshes', async () => {
    const w = world(50);
    w.tracker.missing.add('PROJ-7');
    for (let i = 0; i < 10; i += 1) await w.round();
    expect(w.notes.some((n) => n.includes('key PROJ-7 refused (400), held 24h'))).toBe(true);
    const left = [...w.assignees()].filter(([, a]) => a !== 'Иван Смирнов').map(([k]) => k);
    expect(left).toEqual(['PROJ-7']);
    // Отложенный ключ не спрашивается до конца суток, после — снова.
    const asked = () => w.tracker.calls.flat().filter((k) => k === 'PROJ-7').length;
    const before = asked();
    w.tick(7 * HOUR);
    await w.round();
    expect(asked()).toBe(before);
    w.tick(18 * HOUR);
    await w.round();
    expect(asked()).toBe(before + 1);
    // Заметки — служебные строки, текста тикета в них нет.
    expect(w.notes.join('\n')).not.toContain('Тикет');
  });

  it('a 429 stops the round and hands its Retry-After back; nothing is marked checked', async () => {
    const w = world(120);
    w.tracker.retryAfterMs = 60_000;
    const r = await w.round();
    expect(r).toMatchObject({ refreshed: 0, retryAfterMs: 60_000 });
    expect(w.tracker.calls).toHaveLength(1);
    w.tracker.retryAfterMs = 0;
    await w.round();
    expect(w.tracker.calls.slice(1).map((c) => c.length)).toEqual([50, 50, 20]);
  });

  it('nothing to backfill: the tracker port is never asked for', async () => {
    const w = world(3);
    let asked = 0;
    const refresh = createTicketRefresh({
      now: () => 1_000,
      note: () => undefined,
      read: jiraRead,
    });
    const port = () => {
      asked += 1;
      return { port: w.port };
    };
    await refresh.round(JIRA, port, w.board, new Set(['PROJ-1', 'PROJ-2', 'PROJ-3']));
    expect(asked).toBe(0);
  });
});

describe('inbox poller with the backfill', () => {
  it('the poll reads 1 ticket, the backfill the other 60; a Retry-After from it holds the source', async () => {
    const w = world(61);
    let clock = 10_000;
    const searches: string[] = [];
    let backfillRetry = 0;
    let pollAssignee = 'Анна Петрова';
    const port: CoreTracker = {
      ...w.port,
      async search(q) {
        searches.push(q.jql);
        if (!q.jql.startsWith('key in'))
          return { value: { issues: [issue(1, { assignee: pollAssignee })], truncated: false } };
        if (backfillRetry > 0)
          return { unknown: 'jira search: rate-limited (http 429)', retryAfterMs: backfillRetry };
        return w.port.search(q);
      },
    };
    const poller = createInboxPoller({
      config: () =>
        ({
          value: { doc: { v: 1, inbox: { sources: [JIRA] } }, digest: 'd', issues: [] },
        }) as unknown as { value: ConfigView },
      tracker: () => ({ port }),
      forgeInbox: () => ({ unknown: 'none' }),
      board: () => w.board,
      autoQueueCmd: () => null,
      now: () => clock,
      note: () => undefined,
    });
    await poller.poll();
    expect(searches.filter((j) => j.startsWith('key in'))).toHaveLength(2);
    expect(w.assignees().get('PROJ-61')).toBe('Иван Смирнов');
    expect(w.assignees().get('PROJ-1')).toBe('Анна Петрова');

    // Тикет из сотни опроса сменил исполнителя: приём пишет тихое обновление сам, без пометки.
    pollAssignee = 'Олег Ким';
    await poller.poll();
    expect(w.assignees().get('PROJ-1')).toBe('Олег Ким');

    clock += 7 * HOUR;
    backfillRetry = 120_000;
    await poller.poll();
    const count = searches.length;
    clock += 60_000;
    const held = await poller.poll();
    expect(held[0]).toMatchObject({ unknown: expect.stringMatching(/^rate-limited/) });
    expect(searches).toHaveLength(count);
  });
});
