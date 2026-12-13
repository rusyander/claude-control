import { BOARD_DEFAULTS, type ConfigView } from '@agentdeck/contracts/core/config';
import type { InboxSource } from '@agentdeck/contracts/core/inbox';
import { startStubTracker, type StubIssueSeed, type StubTracker } from '@agentdeck/stub-tracker';
import { afterEach, describe, expect, it } from 'vitest';
import { createJiraTracker } from '../../adapters/tracker/index.ts';
import { tempDir } from '../../journal/__fixtures__/journal-harness.ts';
import { createBoardPort } from '../board/board.ts';
import { createBoardStore } from '../board/store.ts';
import { applyIntake, withDigest } from './dedupe.ts';
import { draftOf } from './kind.ts';
import { createInboxPoller, jiraRead } from './poller.ts';

/**
 * Свойства тикета по настоящей дороге (A1, A3): заглушка Jira по HTTP (своя установка — её 400 на
 * несуществующий ключ и есть то, что делит пачку), общий клиент `@agentdeck/trackers`, переходник
 * ядра, опрос, дочитка и настоящая доска на диске. Подменены только часы.
 */

const HOUR = 3_600_000;
const running: StubTracker[] = [];
afterEach(async () => {
  await Promise.all(running.splice(0).map((t) => t.stop()));
});

const SOURCE: Extract<InboxSource, { system: 'jira' }> = {
  id: 'jira-main',
  system: 'jira',
  enabled: true,
  repos: {},
  jira: { labels: [], assignedToMe: true },
};

async function world(count: number) {
  const issues: StubIssueSeed[] = Array.from({ length: count }, (_, i) => ({
    key: `PROJ-${i + 1}`,
    summary: `Тикет ${i + 1}`,
    type: 'Bug',
    assignee: 'agent',
    reporter: 'owner',
    components: ['Платежи'],
    labels: ['frontend'],
  }));
  const tracker = await startStubTracker({ deployment: 'server', issues });
  running.push(tracker);
  let clock = 1_000_000;
  const store = createBoardStore({ root: tempDir('ticket-int-') });
  const board = createBoardPort({
    store,
    tasks: { states: () => ({ states: [] }) } as never,
    section: () => BOARD_DEFAULTS,
    now: () => clock,
    onWrite: () => undefined,
  });
  const port = createJiraTracker({
    site: { baseUrl: tracker.url, deployment: 'server' },
    email: '',
    token: tracker.tokens.agent!,
    fetch: fetch as never,
    timeoutMs: 5_000,
  });
  const notes: string[] = [];
  const poller = createInboxPoller({
    config: () =>
      ({
        value: { doc: { v: 1, inbox: { sources: [SOURCE] } }, digest: 'd', issues: [] },
      }) as unknown as { value: ConfigView },
    tracker: () => ({ port }),
    forgeInbox: () => ({ unknown: 'none' }),
    board: () => board,
    autoQueueCmd: () => null,
    now: () => clock,
    note: (m) => notes.push(m),
  });
  const searches = () => tracker.requests.filter((r) => r.path.includes('/search')).length;
  const human = (name: string) => tracker.users.find((u) => u.name === name)!.displayName;
  /** Записи доски для `n` тикетов, заведённые до свойств: только метки и тип, без людей. */
  const seed = (n: number, extra: string[] = []) => {
    const keys = [...Array.from({ length: n }, (_, i) => `PROJ-${i + 1}`), ...extra];
    const drafts = keys.map((key) =>
      withDigest(
        draftOf(
          SOURCE,
          jiraRead(SOURCE, {
            key,
            summary: key,
            status: '',
            type: 'Bug',
            labels: ['frontend'],
            url: `${tracker.url}/browse/${key}`,
          })!,
          1,
        ),
      ),
    );
    board.intake!(null, (file, ctx) => ({
      write: true,
      value: applyIntake(file, drafts, { ...ctx, queueBy: null }),
    }));
  };
  return {
    tracker,
    store,
    board,
    poller,
    notes,
    searches,
    human,
    seed,
    tick: (ms: number) => {
      clock += ms;
    },
  };
}

describe('inbox ticket facts over HTTP (A1, A3)', { timeout: 60_000 }, () => {
  it('a 150-ticket source: the poll reads 100, the backfill the other 50 in the same round', async () => {
    const w = await world(150);
    // Все 150 записей уже на доске (заведены прежними кругами) — без свойств, как до этой правки.
    w.seed(150);
    expect(w.store.read().entries.every((e) => e.ticket?.assignees.length === 0)).toBe(true);
    const before = w.searches();
    const [report] = await w.poller.poll();
    expect(report).toMatchObject({ created: [], existing: expect.any(Array) });
    expect((report as { existing: string[] }).existing).toHaveLength(100);
    // Один запрос опроса (сотня) и один запрос дочитки (оставшиеся 50 ключей).
    expect(w.searches() - before).toBe(2);
    const entries = w.store.read().entries;
    expect(entries).toHaveLength(150);
    for (const e of entries)
      expect(e.ticket).toEqual({
        assignees: [w.human('agent')],
        author: w.human('owner'),
        labels: ['frontend'],
        components: ['Платежи'],
        status: 'To Do',
        priority: 'Medium',
        type: 'Bug',
        // Категорию и время правки отдаёт сам трекер (A3 доски): время — ISO UTC.
        statusCategory: 'new',
        updatedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/),
      });

    // Исполнитель сменился у тикета вне свежей сотни: опрос его не видит, дочитка — через 6 часов.
    const oldest = entries.find((e) => e.source.key === 'PROJ-1')!;
    w.tracker.upsertIssue({ key: 'PROJ-1', assignee: 'owner' });
    w.tick(7 * HOUR);
    await w.poller.poll();
    const after = w.store.read().entries.find((e) => e.entryId === oldest.entryId)!;
    // PROJ-1 больше не «мой» — опрос его не читает; дочитка по ключу видит нового исполнителя.
    expect(after.ticket?.assignees).toEqual([w.human('owner')]);
    expect(after.reason).toBe(oldest.reason);
    expect(after.digest).toBe(oldest.digest);
  });

  it('an entry whose ticket is gone: the server 400 splits the batch, the rest refresh, the key is held', async () => {
    const w = await world(30);
    // PROJ-999 — запись тикета, которого на трекере больше нет (удалён): своя Jira отказывает
    // всему `key in (…)`. Опрос видит только 3 «моих» тикета, остальные 27 + призрак — дочитке.
    w.seed(30, ['PROJ-999']);
    for (let i = 4; i <= 30; i += 1) w.tracker.upsertIssue({ key: `PROJ-${i}`, assignee: null });
    for (let round = 0; round < 8; round += 1) {
      await w.poller.poll();
      w.tick(60_000);
    }
    expect(w.notes.some((n) => /backfill: batch of \d+ refused \(400\)/.test(n))).toBe(true);
    expect(w.notes.some((n) => n.includes('key PROJ-999 refused (400), held 24h'))).toBe(true);
    const byKey = new Map(w.store.read().entries.map((e) => [e.source.key, e.ticket]));
    expect(byKey.get('PROJ-20')?.assignees).toEqual([]);
    expect(byKey.get('PROJ-2')?.assignees).toEqual([w.human('agent')]);
    // Отложенный ключ больше не спрашивается: круги идут без новых запросов дочитки.
    const asked = w.searches();
    await w.poller.poll();
    expect(w.searches()).toBe(asked + 1);
  });
});
