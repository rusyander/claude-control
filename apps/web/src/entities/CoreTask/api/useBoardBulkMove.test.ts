import { describe, expect, it } from 'vitest';
import type { BoardCard } from '@agentdeck/contracts/core/board';
import type { BoardMoveBody } from '@agentdeck/contracts/core/panel-api';
import { planBulk, planGroup } from '../model/bulkMove';
import { runBulkMoves } from './useBoardBulkMove';

const UUID = (n: number) => `0190a2b4-0000-7000-8000-${String(n).padStart(12, '0')}`;

function entry(n: number): BoardCard {
  const id = UUID(n);
  return {
    kind: 'entry',
    id,
    entryId: id,
    column: 'inbox',
    title: `e${n}`,
    stop: 'mr',
    waiting: false,
    questions: 0,
    takeover: null,
    moves: ['queue', 'work', 'rejected'],
    createdAt: n,
  };
}

/** Ядро-подделка: журнал вызовов в порядке времени и число страницы, отданное последним. */
function fakeCore(failOn: (n: number) => 'refuse' | 'silent' | null = () => null) {
  const log: string[] = [];
  const bodies: BoardMoveBody[] = [];
  let issued = 0;
  let inFlight = 0;
  let maxInFlight = 0;
  return {
    log,
    bodies,
    maxInFlight: () => maxInFlight,
    deps: {
      page: 'page-1',
      nonce: async (page: string) => {
        log.push(`nonce:${page}`);
        issued += 1;
        return `n${issued}`;
      },
      post: async (body: BoardMoveBody) => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await Promise.resolve();
        inFlight -= 1;
        log.push(`post:${body.proof.nonce}`);
        bodies.push(body);
        const fail = failOn(bodies.length);
        if (fail === 'refuse') {
          throw Object.assign(new Error('409'), {
            response: { status: 409, data: { error: 'refused', code: 'move' } },
          });
        }
        if (fail === 'silent') throw new Error('network down');
        return {};
      },
    },
  };
}

describe('bulk move run', () => {
  const cards = Array.from({ length: 5 }, (_, i) => entry(i + 1));

  it('fetches one fresh proof per move and sends them one after another, never in parallel', async () => {
    const core = fakeCore();
    const plan = planBulk(cards, 'queue');
    const results = await runBulkMoves(plan, core.deps, { stopped: () => false });
    expect(results.map((r) => r.outcome)).toEqual(Array(5).fill('moved'));
    expect(core.log).toEqual([
      'nonce:page-1',
      'post:n1',
      'nonce:page-1',
      'post:n2',
      'nonce:page-1',
      'post:n3',
      'nonce:page-1',
      'post:n4',
      'nonce:page-1',
      'post:n5',
    ]);
    expect(core.maxInFlight()).toBe(1);
    expect(new Set(core.bodies.map((b) => b.proof.nonce)).size).toBe(5);
    expect(core.bodies.map((b) => b.cmdId)).toEqual(plan.items.map((i) => i.cmdId));
    expect(core.bodies.every((b) => b.to === 'queue')).toBe(true);
    expect(core.bodies.map((b) => b.entryId)).toEqual(cards.map((c) => c.id));
  });

  it('sends «work» moves in reverse display order', async () => {
    const core = fakeCore();
    await runBulkMoves(planBulk(cards, 'work'), core.deps, { stopped: () => false });
    expect(core.bodies.map((b) => b.entryId)).toEqual([...cards].reverse().map((c) => c.id));
  });

  it('records a refusal per card and goes on with the next one', async () => {
    const core = fakeCore((n) => (n === 2 || n === 4 ? 'refuse' : null));
    const results = await runBulkMoves(planBulk(cards, 'queue'), core.deps, {
      stopped: () => false,
    });
    expect(results.map((r) => r.outcome)).toEqual([
      'moved',
      'refused',
      'moved',
      'refused',
      'moved',
    ]);
    expect(core.bodies).toHaveLength(5);
  });

  it('cuts the queue when the core stops answering: the rest are not sent and keep their keys', async () => {
    const core = fakeCore((n) => (n === 2 ? 'silent' : null));
    const plan = planBulk(cards, 'queue');
    const results = await runBulkMoves(plan, core.deps, { stopped: () => false });
    expect(results.map((r) => r.outcome)).toEqual([
      'moved',
      'noAnswer',
      'stopped',
      'stopped',
      'stopped',
    ]);
    expect(core.bodies).toHaveLength(2);
    expect(results[4]!.item.cmdId).toBe(plan.items[4]!.cmdId);
  });

  it('stops between moves when asked, leaving the unsent cards as stopped', async () => {
    const core = fakeCore();
    let steps = 0;
    const results = await runBulkMoves(planBulk(cards, 'queue'), core.deps, {
      stopped: () => steps >= 2,
      onStep: () => {
        steps += 1;
      },
    });
    expect(results.map((r) => r.outcome)).toEqual([
      'moved',
      'moved',
      'stopped',
      'stopped',
      'stopped',
    ]);
    expect(core.bodies).toHaveLength(2);
  });

  it('reports progress after every move', async () => {
    const core = fakeCore();
    const seen: number[] = [];
    await runBulkMoves(planBulk(cards, 'queue'), core.deps, {
      stopped: () => false,
      onStep: (r) => seen.push(r.length),
    });
    expect(seen).toEqual([1, 2, 3, 4, 5]);
  });
});

describe('group run', () => {
  it('sends one group move per joining card on the anchor entry, each with a fresh nonce and its own key', async () => {
    const core = fakeCore();
    const [anchor, ...rest] = [1, 2, 3, 4].map(entry);
    const plan = planGroup(anchor!, rest);
    const results = await runBulkMoves(plan, core.deps, { stopped: () => false });
    expect(results.map((r) => r.outcome)).toEqual(['moved', 'moved', 'moved']);
    expect(core.bodies.map((b) => [b.entryId, b.to, b.entryIds])).toEqual(
      rest.map((c) => [anchor!.id, 'group', [c.id]]),
    );
    expect(new Set(core.bodies.map((b) => b.cmdId)).size).toBe(3);
    expect(core.log.filter((l) => l.startsWith('nonce')).length).toBe(3);
    // Ни у одного хода нет `taskId`: двигается запись-якорь, а не присоединяемая карточка.
    expect(core.bodies.every((b) => b.taskId === undefined)).toBe(true);
  });
});
