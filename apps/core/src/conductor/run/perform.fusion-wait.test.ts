import { describe, expect, it, vi } from 'vitest';
import type { NextAction } from '../next/next.types.ts';
import { awaitFusionModels, perform } from './perform.ts';
import type { PerformCtx } from './moves.ts';

/**
 * Два остатка исполнителя: ожидание слота слияния обрывает остановка исполнителя (F-137), а остановка
 * шага человеком пишет признак `byHuman` в `step.ended` (F-23). Журнал и экономика подделаны — их
 * границы; сами `awaitFusionModels` и `perform` настоящие.
 */

const unread = { ok: false, modelsUnread: true } as const;

function waitCtx(over: { readyMs: number; stopSignal?: Promise<void> }) {
  const asked: string[] = [];
  const ctx = {
    task: { taskId: 't1' },
    deps: {
      economy: {
        windows: () => [],
        routingEnv: () => {
          asked.push('env');
          return { windows: [] };
        },
        // Чтение, которое не кончается: ожидание держит только свой предел или остановка.
        ready: () => {
          asked.push('ready');
          return new Promise<void>(() => undefined);
        },
        readyMs: over.readyMs,
      },
    },
    ...(over.stopSignal ? { stopSignal: over.stopSignal } : {}),
  } as unknown as Pick<PerformCtx, 'task' | 'deps' | 'stopSignal'>;
  return { ctx, asked };
}

describe('awaitFusionModels: the slot wait ends with the executor stop (F-137)', () => {
  it('a stop during the wait returns at once, not after readyMs, and starts no second wait', async () => {
    let stop: () => void = () => undefined;
    const stopSignal = new Promise<void>((resolve) => {
      stop = resolve;
    });
    const { ctx, asked } = waitCtx({ readyMs: 30_000, stopSignal });
    const started = Date.now();
    const pending = awaitFusionModels(ctx, () => unread, undefined);
    await new Promise((r) => setTimeout(r, 40));
    expect(asked).toEqual(['ready']);
    stop();
    await pending;
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(asked).toEqual(['ready', 'env']);
  });

  it('without a stop the wait still runs to its own bound, FUSION_UNREAD_WAITS times', async () => {
    const { ctx, asked } = waitCtx({ readyMs: 20 });
    await awaitFusionModels(ctx, () => unread, undefined);
    expect(asked).toEqual(['ready', 'env', 'ready', 'env']);
  });

  it('a slot that is not refused over unread models does not wait', async () => {
    const { ctx, asked } = waitCtx({ readyMs: 20 });
    await awaitFusionModels(ctx, () => ({ ok: false }), undefined);
    expect(asked).toEqual([]);
  });
});

describe('perform stop-step: the human flag reaches step.ended (F-23)', () => {
  async function endedRow(a: NextAction) {
    const append = vi.fn();
    const ctx = {
      task: { state: { steps: { s1: { state: 'running' } } }, append },
      live: new Map(),
      deps: {},
    } as unknown as PerformCtx;
    await perform(ctx, a);
    const rows = append.mock.calls.map(
      (c) => c[0] as { kind: string; data: Record<string, unknown> },
    );
    return rows.find((r) => r.kind === 'step.ended')?.data;
  }

  it('byHuman: true is written on the row', async () => {
    const data = await endedRow({
      kind: 'stop-step',
      stepId: 's1',
      reason: 'budget: spent 2 of 1 ms',
      byHuman: true,
    });
    expect(data).toMatchObject({ outcome: 'failed', byHuman: true });
  });

  it('no flag: the row carries none (old behaviour, not a false)', async () => {
    const data = await endedRow({
      kind: 'stop-step',
      stepId: 's1',
      reason: 'budget: spent 2 of 1 ms',
    });
    expect(data).toMatchObject({ outcome: 'failed' });
    expect(data).not.toHaveProperty('byHuman');
  });
});
