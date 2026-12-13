import { describe, expect, it } from 'vitest';
import type { BoardCard, BoardMoveTo } from '@agentdeck/contracts/core/board';
import {
  inDisplayOrder,
  movableCount,
  planBulk,
  planGroup,
  retryPlan,
  tallyOf,
  type BulkResult,
} from './bulkMove';

function entry(id: string, moves: BoardMoveTo[], extra: Partial<BoardCard> = {}): BoardCard {
  return {
    kind: 'entry',
    id,
    entryId: id,
    column: 'inbox',
    title: id,
    stop: 'mr',
    waiting: false,
    questions: 0,
    takeover: null,
    moves,
    createdAt: 1,
    ...extra,
  };
}

const ids = () => {
  let n = 0;
  return () => `cmd-${++n}`;
};

describe('bulk move plan', () => {
  const inbox = [
    entry('a', ['queue', 'work', 'rejected'], { createdAt: 1 }),
    entry('b', ['queue', 'work', 'rejected'], { createdAt: 2 }),
    entry('c', ['rejected'], { createdAt: 3 }),
    entry('d', ['queue', 'work', 'rejected'], { createdAt: 4 }),
  ];

  it('moves the cards the core allowed, in display order, each with its own key', () => {
    const plan = planBulk(inbox, 'queue', ids());
    expect(plan.items.map((i) => i.card.id)).toEqual(['a', 'b', 'd']);
    expect(plan.items.map((i) => i.cmdId)).toEqual(['cmd-1', 'cmd-2', 'cmd-3']);
    expect(new Set(plan.items.map((i) => i.cmdId)).size).toBe(3);
  });

  it('names the cards without that move as skipped and never plans them', () => {
    const plan = planBulk(inbox, 'queue');
    expect(plan.skipped.map((c) => c.id)).toEqual(['c']);
    expect(plan.items.some((i) => i.card.id === 'c')).toBe(false);
    expect(movableCount(inbox, 'queue')).toBe(3);
    expect(movableCount(inbox, 'inbox')).toBe(0);
  });

  it('reverses the order for «work» so the first shown card ends at the head of the column', () => {
    const plan = planBulk(inbox, 'work');
    expect(plan.items.map((i) => i.card.id)).toEqual(['d', 'b', 'a']);
    expect(planBulk(inbox, 'rejected').items.map((i) => i.card.id)).toEqual(['a', 'b', 'c', 'd']);
  });

  it('orders a mixed selection by column first, then by the column order, whatever the input order', () => {
    const queued = entry('q', ['inbox', 'rejected'], { column: 'queue', createdAt: 0 });
    const shuffled = [inbox[3]!, queued, inbox[0]!];
    expect(inDisplayOrder(shuffled).map((c) => c.id)).toEqual(['a', 'd', 'q']);
    expect(planBulk(shuffled, 'rejected').items.map((i) => i.card.id)).toEqual(['a', 'd', 'q']);
  });

  it('does not move a card into the column it already stands in, though the core allows the reorder', () => {
    const queued = entry('q', ['inbox', 'queue', 'work', 'rejected'], { column: 'queue' });
    const mixed = [inbox[0]!, queued];
    expect(planBulk(mixed, 'queue').items.map((i) => i.card.id)).toEqual(['a']);
    expect(planBulk(mixed, 'queue').skipped.map((c) => c.id)).toEqual(['q']);
    expect(movableCount(mixed, 'inbox')).toBe(1);
    expect(planBulk(mixed, 'work').items.map((i) => i.card.id)).toEqual(['q', 'a']);
  });

  it('plans nothing for an empty selection', () => {
    const plan = planBulk([], 'queue');
    expect(plan.items).toEqual([]);
    expect(plan.skipped).toEqual([]);
  });
});

describe('retry plan', () => {
  const plan = planBulk(
    [
      entry('a', ['queue']),
      entry('b', ['queue'], { createdAt: 2 }),
      entry('c', ['queue'], { createdAt: 3 }),
      entry('d', ['queue'], { createdAt: 4 }),
    ],
    'queue',
    ids(),
  );
  const [a, b, c, d] = plan.items;
  const results: BulkResult[] = [
    { item: a!, outcome: 'moved' },
    { item: b!, outcome: 'refused', error: new Error('no') },
    { item: c!, outcome: 'noAnswer', error: new Error('net') },
    { item: d!, outcome: 'stopped' },
  ];

  it('drops the moved, gives a refused card a fresh key and replays the rest under the old one', () => {
    const again = retryPlan(plan, results, () => 'fresh');
    expect(again.to).toBe('queue');
    expect(again.items.map((i) => [i.card.id, i.cmdId])).toEqual([
      ['b', 'fresh'],
      ['c', c!.cmdId],
      ['d', d!.cmdId],
    ]);
  });

  it('tallies moved, refused and the rest', () => {
    expect(tallyOf(results)).toEqual({ moved: 1, refused: 1, rest: 2 });
    expect(tallyOf([])).toEqual({ moved: 0, refused: 0, rest: 0 });
  });
});

describe('group plan', () => {
  const anchor = entry('a', ['group'], { groupId: 'group-1' });
  const others = [entry('b', ['group']), entry('c', ['group'])];

  it('one item per joining card, each with its own key; the anchor stays outside the items', () => {
    const plan = planGroup(anchor, others, ids());
    expect(plan.to).toBe('group');
    expect(plan.anchor?.id).toBe('a');
    expect(plan.items.map((i) => [i.card.id, i.cmdId])).toEqual([
      ['b', 'cmd-1'],
      ['c', 'cmd-2'],
    ]);
    expect(plan.skipped).toEqual([]);
  });

  it('a retry keeps the anchor: the refused card gets a fresh key, the silent one its old key', () => {
    const plan = planGroup(anchor, others, ids());
    const [b, c] = plan.items;
    const again = retryPlan(
      plan,
      [
        { item: b!, outcome: 'refused', error: new Error('no') },
        { item: c!, outcome: 'noAnswer', error: new Error('net') },
      ],
      () => 'fresh',
    );
    expect(again.to).toBe('group');
    expect(again.anchor?.id).toBe('a');
    expect(again.items.map((i) => i.cmdId)).toEqual(['fresh', c!.cmdId]);
  });
});
