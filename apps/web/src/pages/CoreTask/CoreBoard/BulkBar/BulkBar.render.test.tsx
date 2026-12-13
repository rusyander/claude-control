import { describe, expect, it } from 'vitest';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { BoardCard, BoardMoveTo } from '@agentdeck/contracts/core/board';
import {
  inDisplayOrder,
  planBulk,
  planGroup,
  type BulkResult,
  type BulkRun,
} from '@entities/CoreTask';
import { i18n } from '@shared/config/i18n';
import { card } from '../../model/__fixtures__/inboxCards';
import type { PreparedAction } from '../../model/boardSearch';
import { BulkBar, preparedSelector, type BulkActions } from './BulkBar';
import { groupVerdict } from './bulkGroup';
import { mergeVerdict } from './bulkMerge';

/**
 * Строка массовых ходов на разметке: счёт тех, кому ядро ход разрешило, «Объединить в одну
 * задачу» с причиной отказа, ход прогона и итог с причинами отказов словами панели.
 */

async function render(node: ReactNode, lang = 'ru'): Promise<string> {
  await i18n.changeLanguage(lang);
  return renderToStaticMarkup(
    <QueryClientProvider client={new QueryClient()}>{node}</QueryClientProvider>,
  );
}

const noop = () => {};
const ALL: BoardMoveTo[] = ['queue', 'work', 'inbox', 'rejected', 'merge'];

function entries(n: number, moves: BoardMoveTo[] = ALL): BoardCard[] {
  return Array.from({ length: n }, (_, i) => card(i + 1, undefined, { moves }));
}

function actions(cards: readonly BoardCard[], over: Partial<BulkActions> = {}): BulkActions {
  return {
    run: null,
    stop: noop,
    dismiss: noop,
    request: noop,
    pending: null,
    confirm: noop,
    cancel: noop,
    retry: noop,
    verdict: mergeVerdict(cards),
    groupVerdict: groupVerdict(cards),
    groupNow: noop,
    merge: { isError: false, isSuccess: false, isPending: false, reset: noop },
    mergeNow: noop,
    busy: false,
    ...over,
  } as BulkActions;
}

function bar(cards: BoardCard[], over: Partial<BulkActions> = {}, lang = 'ru') {
  return render(<BulkBar cards={cards} actions={actions(cards, over)} onClear={noop} />, lang);
}

describe('bulk bar', () => {
  it('shows the count with a clear button, and announces the same count in the live region', async () => {
    const html = await bar(entries(3));
    expect(html).toContain('role="toolbar"');
    expect(html).toContain('aria-label="Действия с выбранными"');
    expect(html).toContain('data-board-bulk-count="3"');
    expect(html.match(/Выбрано: 3/g)).toHaveLength(2);
    expect(html).toContain('Снять выбор');
    expect(html).toMatch(/role="status"[^>]*aria-live="polite"/);
  });

  it('nothing selected: the live region stays in place and empty, no toolbar', async () => {
    const html = await bar([]);
    expect(html).not.toContain('role="toolbar"');
    expect(html).toMatch(/role="status"[^>]*aria-live="polite"[^>]*><\/span>/);
  });

  it('every move button counts the cards the core allowed it for: all, some or none', async () => {
    const cards = [
      ...entries(2),
      card(3, undefined, { moves: ['rejected'] }),
      card(4, undefined, { moves: ['queue', 'rejected'] }),
    ];
    const html = await bar(cards);
    expect(html).toMatch(/data-board-bulk-move="queue"[^>]*>В очередь \(3 из 4\)/);
    expect(html).toMatch(/data-board-bulk-move="rejected"[^>]*>Отклонить \(4\)/);
    expect(html).toMatch(/data-board-bulk-move="work"[^>]*>В работу \(2 из 4\)/);
    const none = await bar(entries(2, ['rejected']));
    expect(none).toMatch(/<button[^>]*disabled=""[^>]*data-board-bulk-move="queue"/);
    expect(none).toContain('Ни у одной из выбранных карточек этого хода сейчас нет');
  });

  it('a card already in the target column is not counted, though the core allows the reorder', async () => {
    const queued = card(9, undefined, { column: 'queue', moves: ['queue', 'inbox', 'rejected'] });
    const html = await bar([...entries(2), queued]);
    expect(html).toMatch(/data-board-bulk-move="queue"[^>]*>В очередь \(2 из 3\)/);
    expect(html).toMatch(/data-board-bulk-move="inbox"[^>]*>Во входящие \(1 из 3\)/);
  });

  it('English names the moves the way the card window does', async () => {
    const html = await bar(entries(2, ['queue']), {}, 'en');
    expect(html).toMatch(/data-board-bulk-move="queue"[^>]*>To queue \(2\)/);
    expect(html).toContain('Merge into one task');
  });

  it('buttons are off while a run is in flight', async () => {
    const html = await bar(entries(2), { busy: true });
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*data-board-bulk-move="queue"/);
  });
});

describe('merge verdict and its button', () => {
  it('needs two or more inbox entries the core lets merge, at most the move takes', () => {
    expect(mergeVerdict(entries(1))).toEqual({ ok: false, reason: 'few' });
    expect(mergeVerdict([])).toEqual({ ok: false, reason: 'few' });
    expect(mergeVerdict([...entries(2), card(3, undefined, { moves: ['queue'] })])).toEqual({
      ok: false,
      reason: 'notMergeable',
    });
    expect(mergeVerdict([...entries(2), card(3, undefined, { kind: 'task', moves: ALL })])).toEqual(
      { ok: false, reason: 'notMergeable' },
    );
    const two = mergeVerdict(entries(2));
    expect(two.ok && two.target.id).toBe('e-1');
    expect(two.ok && two.others.map((c) => c.id)).toEqual(['e-2']);
    const edge = mergeVerdict(entries(16));
    expect(edge.ok).toBe(true);
    expect(mergeVerdict(entries(17))).toEqual({ ok: false, reason: 'many' });
  });

  it('is on with the target named in the hint, off with the reason as the hint', async () => {
    const on = await bar(entries(3));
    expect(on).toContain('data-board-bulk-merge="ok"');
    expect(on).not.toMatch(/<button[^>]*disabled=""[^>]*data-board-bulk-merge/);
    expect(on).toContain('первую из показанных: «Тикет 1»');
    const few = await bar(entries(1));
    expect(few).toMatch(/<button[^>]*disabled=""[^>]*data-board-bulk-merge="few"/);
    expect(few).toContain('Выберите не меньше двух записей «Входящих»');
    const many = await bar(entries(17));
    expect(many).toContain('data-board-bulk-merge="many"');
    expect(many).toContain('не больше 16 записей');
  });

  it('shows the core refusal in panel words, with the core prose as the hint', async () => {
    const refusal = Object.assign(new Error('x'), {
      response: {
        status: 409,
        data: {
          error: 'merge would carry 18 ticket snapshots; one task takes at most 16',
          code: 'move',
        },
      },
    });
    const html = await bar(entries(3), {
      merge: { isError: true, isSuccess: false, isPending: false, error: refusal, reset: noop },
    } as unknown as Partial<BulkActions>);
    expect(html).toContain('data-board-bulk-merge-result="refused"');
    expect(html).toContain('Объединение не принято: вышло бы тикетов: 18');
    expect(html).toContain('title="merge would carry 18 ticket snapshots');
  });
});

describe('run line', () => {
  const cards = entries(14, ['queue', 'rejected']);

  function run(results: BulkResult[], running: boolean): BulkRun {
    const plan = planBulk(cards, 'queue');
    return { plan, running, done: results.length, results };
  }

  function outcomes(): BulkResult[] {
    const plan = planBulk(cards, 'queue');
    return plan.items.map((item, i) => {
      if (i === 3 || i === 9) {
        return {
          item,
          outcome: 'refused',
          error: Object.assign(new Error('x'), {
            response: {
              status: 409,
              data: {
                error: 'refused',
                code: 'move',
                reason: 'move queue is not allowed from started',
              },
            },
          }),
        } satisfies BulkResult;
      }
      return { item, outcome: 'moved' } satisfies BulkResult;
    });
  }

  it('while moving: progress of the whole, a stop button, no retry', async () => {
    const part = outcomes().slice(0, 7);
    const html = await bar(cards, { run: run(part, true), busy: true });
    expect(html).toContain('data-board-bulk-run="running"');
    expect(html).toContain('Перемещено 7 из 14');
    expect(html).toContain('data-board-bulk-stop');
    expect(html).not.toContain('data-board-bulk-retry');
  });

  it('after the run: moved and refused counts, retry of the refused, refusals in panel words', async () => {
    const html = await bar([], { run: run(outcomes(), false) });
    expect(html).toContain('data-board-bulk-run="done"');
    expect(html).toContain('Перемещено 12, отказано 2');
    expect(html).toContain('Повторить (2)');
    expect(html).toContain('data-board-bulk-refusals');
    expect(html).toMatch(/«Тикет 4» — карточка уже «[^»]+» — ход «В очередь» отсюда не делается/);
    expect(html).toContain('title="move queue is not allowed from started"');
    expect(html).not.toContain('data-board-bulk-stop');
  });

  it('a clean run has no retry and no refusals; a silent core is told as such and counts as left', async () => {
    const clean = outcomes().map((r) => ({ item: r.item, outcome: 'moved' }) as BulkResult);
    const done = await bar([], { run: run(clean, false) });
    expect(done).toContain('Перемещено 14');
    expect(done).not.toContain('data-board-bulk-retry');
    expect(done).not.toContain('data-board-bulk-refusals');
    const silent = outcomes().slice(0, 14);
    silent[5] = { item: silent[5]!.item, outcome: 'noAnswer', error: new Error('down') };
    for (let i = 6; i < 14; i += 1) silent[i] = { item: silent[i]!.item, outcome: 'stopped' };
    const cut = await bar([], { run: run(silent, false) });
    expect(cut).toContain('Перемещено 4, отказано 1, осталось 9');
    expect(cut).toContain('ядро не ответило');
    expect(cut).toContain('Повторить (10)');
  });

  it('names how many selected cards had no such move', async () => {
    const plan = planBulk([...cards, card(99, undefined, { moves: ['rejected'] })], 'queue');
    const html = await bar([], { run: { plan, running: false, done: 0, results: [] } });
    expect(html).toContain('Без этого хода осталось карточек: 1');
  });
});

describe('prepared by the panel assistant', () => {
  const withPrepared = (prepared: PreparedAction | null, cards = entries(3)) =>
    render(<BulkBar cards={cards} actions={actions(cards)} onClear={noop} prepared={prepared} />);

  it('arms exactly the named button and says who prepared it; nothing is sent by rendering', async () => {
    const html = await withPrepared('queue');
    expect(html).toContain('data-board-bulk-prepared="queue"');
    expect(html).toContain('Подготовлено ассистентом панели: «В очередь»');
    expect(html.match(/data-board-bulk-armed="true"/g)).toHaveLength(1);
    expect(html).toMatch(/data-board-bulk-move="queue"[^>]*data-board-bulk-armed="true"/);
    expect(await withPrepared('merge')).toMatch(
      /data-board-bulk-merge="ok"[^>]*data-board-bulk-armed="true"/,
    );
    expect(await withPrepared('group', entries(3, [...ALL, 'group']))).toMatch(
      /data-board-bulk-group="ok"[^>]*data-board-bulk-armed="true"/,
    );
  });

  it('no preparation, no note and nothing armed; no selection, no bar at all', async () => {
    const html = await withPrepared(null);
    expect(html).not.toContain('data-board-bulk-prepared');
    expect(html).not.toContain('data-board-bulk-armed');
    expect(await withPrepared('queue', [])).not.toContain('data-board-bulk-prepared');
  });

  it('finds the button of each prepared move', () => {
    expect(preparedSelector('queue')).toBe('[data-board-bulk-move="queue"]');
    expect(preparedSelector('rejected')).toBe('[data-board-bulk-move="rejected"]');
    expect(preparedSelector('merge')).toBe('[data-board-bulk-merge]');
    expect(preparedSelector('group')).toBe('[data-board-bulk-group]');
  });
});

describe('group verdict and its button', () => {
  const groupable = (n: number, over: Partial<BoardCard> = {}): BoardCard =>
    card(n, undefined, { moves: ['queue', 'group'], ...over });

  it('needs two or more entries the core lets group; the first shown is the anchor', () => {
    expect(groupVerdict([groupable(1)])).toEqual({ ok: false, reason: 'few' });
    const three = [groupable(2), groupable(1), groupable(3)];
    const got = groupVerdict(three);
    expect(got.ok && got.anchor.id).toBe(inDisplayOrder(three)[0]!.id);
    expect(got.ok && got.others).toHaveLength(2);
    expect(groupVerdict([groupable(1), card(2, undefined, { moves: ['queue'] })])).toEqual({
      ok: false,
      reason: 'notGroupable',
    });
    expect(
      groupVerdict([groupable(1), groupable(2, { kind: 'task', entryId: undefined })]),
    ).toEqual({ ok: false, reason: 'notGroupable' });
  });

  it('keeps the group an entry already has: the anchor is a member, not the first shown', () => {
    const member = groupable(3, { groupId: 'group-a' });
    const got = groupVerdict([groupable(1), groupable(2), member]);
    expect(got.ok && got.anchor.id).toBe(member.id);
    expect(got.ok && got.others).toHaveLength(2);
  });

  it('refuses entries from two groups: moving between groups goes through «Убрать из группы»', () => {
    expect(
      groupVerdict([groupable(1, { groupId: 'group-a' }), groupable(2, { groupId: 'group-b' })]),
    ).toEqual({ ok: false, reason: 'mixed' });
  });

  it('is on with the anchor named in the hint, off with the reason as the hint', async () => {
    const on = await bar([groupable(1), groupable(2)]);
    expect(on).toContain('data-board-bulk-group="ok"');
    expect(on).toContain('Сделать группой');
    expect(on).toContain('Остальные присоединятся к');
    const off = await bar([groupable(1)]);
    expect(off).toContain('data-board-bulk-group="few"');
    expect(off).toMatch(/<button[^>]*disabled[^>]*data-board-bulk-group="few"/);
    expect(off).toContain('Выберите не меньше двух записей');
    const mixed = await bar([
      groupable(1, { groupId: 'group-a' }),
      groupable(2, { groupId: 'group-b' }),
    ]);
    expect(mixed).toContain('data-board-bulk-group="mixed"');
  });

  it('a group run says linked, not moved', async () => {
    const [anchor, ...rest] = [groupable(1), groupable(2), groupable(3)];
    const plan = planGroup(anchor!, rest);
    const done: BulkRun = {
      plan,
      running: false,
      done: 2,
      results: plan.items.map((item) => ({ item, outcome: 'moved' as const })),
    };
    expect(await bar([], { run: done })).toContain('Связано 2');
    const part: BulkRun = { ...done, running: true, done: 1, results: done.results.slice(0, 1) };
    expect(await bar([], { run: part, busy: true })).toContain('Связано 1 из 2');
  });
});
