import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { RouteRecorder } from '@agentdeck/contracts/core/routes';
import { afterAll, describe, expect, it } from 'vitest';
import { RouteRefused } from '../../../lease.ts';
import { ownDir, ownOptions } from '../__fixtures__/own-options.ts';
import type { SlotHold, SlotQueue } from '../slot.ts';
import { createAcquire } from './acquire.ts';
import { createOwnContext } from './context.ts';
import type { Pending } from './types.ts';
import type { OwnWaiters } from './waiters.ts';

/**
 * F-118: сеанс делегата не встаёт в очередь карты. Место занято между проходом суда и арендой — отказ
 * `local_slot_busy` сразу (шаг уходит на D), а не ожидание, которого суд делегата не обещал.
 */

const base = mkdtempSync(join(tmpdir(), 'own-nowait-'));
afterAll(() => rmSync(base, { recursive: true, force: true }));

const RECORD = (() => undefined) as unknown as RouteRecorder;
const SELF = { pid: process.pid, start: 'now', bootId: 'b' };

/**
 * Слот-заглушка: `held` — занят он или свободен; `acquire` считает вызовы и не отвечает (ожидание,
 * то есть «слот выдан бы или ждал» — отличить можно только по отказу `local_slot_busy`).
 */
function stubSlots(held: boolean): { slots: SlotQueue; waited: () => number } {
  let waited = 0;
  const slots: SlotQueue = {
    acquire: () => {
      waited += 1;
      return new Promise<SlotHold>(() => undefined);
    },
    adopt: () => ({ release: () => undefined }) as unknown as SlotHold,
    reserve: () => {
      throw new Error('not used');
    },
    waiting: () => 0,
    held: () => held,
  };
  return { slots, waited: () => waited };
}

function acquireOver(name: string, held = true) {
  const layout = ownDir(mkdtempSync(join(base, `${name}-`)));
  const ctx = createOwnContext(ownOptions(layout));
  const busy = stubSlots(held);
  ctx.slots = busy.slots;
  ctx.self = SELF;
  const waiters = { raise: async () => undefined } as unknown as OwnWaiters;
  const acquire = createAcquire(ctx, async () => undefined, waiters, {} as never);
  return { acquire, ctx, waited: busy.waited };
}

/** Итог запроса за срок: отказ (его код) или «ещё идёт» — слот просят или ждут, а не отказали. */
async function settle(request: Promise<unknown>): Promise<string> {
  return Promise.race([
    request.then(
      () => 'granted',
      (error: unknown) => (error instanceof RouteRefused ? `refused:${error.code}` : 'failed'),
    ),
    new Promise<string>((resolve) => setTimeout(() => resolve('waiting'), 300)),
  ]);
}

describe('local:own acquire with a busy card slot (F-118)', () => {
  it('a spec with noWait is refused local_slot_busy at once: no queue place, no waiting', async () => {
    const { acquire, ctx, waited } = acquireOver('refuse');
    const spec = { taskId: 't1', sessionId: 's1', model: 'tiny-model', noWait: true } as const;
    const refused = await acquire(spec, RECORD).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(RouteRefused);
    expect(refused).toMatchObject({ code: 'local_slot_busy' });
    expect(waited()).toBe(0);
    expect(ctx.live.size).toBe(0);
  });

  it('without the flag the request still queues behind the holder (the human-started chat waits)', async () => {
    const { acquire, waited } = acquireOver('queue');
    const pending = acquire({ taskId: 't2', sessionId: 's2', model: 'tiny-model' }, RECORD);
    // Очередь не отвечает — запрос должен именно ждать, а не отказать.
    const raced = await Promise.race([
      pending.then(() => 'granted'),
      new Promise((resolve) => setTimeout(() => resolve('waiting'), 300)),
    ]);
    expect(raced).toBe('waiting');
    expect(waited()).toBe(1);
  });

  it('a free slot with noWait is asked for, not refused: the delegated session gets the card (F-86)', async () => {
    const { acquire, ctx, waited } = acquireOver('free', false);
    const outcome = await settle(
      acquire({ taskId: 't3', sessionId: 's3', model: 'tiny-model', noWait: true }, RECORD),
    );
    expect(outcome).toBe('waiting');
    expect(waited()).toBe(1);
    expect(ctx.live.size).toBe(0);
  });

  it('a returned waiter of the past core keeps its place under noWait: its reservation is claimed, no refusal (F-86)', async () => {
    const { acquire, ctx, waited } = acquireOver('reserved');
    let claims = 0;
    ctx.pending.set('waiter:t4', {
      subject: 'waiter',
      label: 't4',
      rank: 1,
      since: 0,
      told: new Set(),
      taskId: 't4',
      reservation: {
        rank: 1,
        granted: false,
        claim: () => {
          claims += 1;
          return new Promise<SlotHold>(() => undefined);
        },
        cancel: () => undefined,
      },
    } as unknown as Pending);
    const outcome = await settle(
      acquire({ taskId: 't4', sessionId: 's4', model: 'tiny-model', noWait: true }, RECORD),
    );
    expect(outcome).toBe('waiting');
    expect(claims).toBe(1);
    expect(waited()).toBe(0);
    expect(ctx.pending.has('waiter:t4')).toBe(false);
  });

  it('the refusal names a busy slot, not another task: the holder may be this task own lease (F-329)', async () => {
    const { acquire } = acquireOver('wording');
    const refused = await acquire(
      { taskId: 't5', sessionId: 's5', model: 'tiny-model', noWait: true },
      RECORD,
    ).catch((error: unknown) => error);
    expect(refused).toMatchObject({ code: 'local_slot_busy' });
    expect(String((refused as Error).message)).not.toContain('another task');
  });
});
