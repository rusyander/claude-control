import { afterEach, describe, expect, it, vi } from 'vitest';
import type { LiveTask } from '../../journal/resume.ts';
import { ECONOMY_READY_MS, economyReady } from './economy-ready.ts';

/**
 * `economyReady` (F-123) сама, без цикла исполнителя: ожидание готовности экономики ограничено,
 * а запись о позднем или упавшем чтении остаётся в заметках — по ней видно, почему суд пошёл по
 * прочитанному. Цикл целиком (порядок `ready` и `routingEnv`) держит `run.economy-ready.test.ts`.
 */

const TASK = { taskId: 't-1' } as unknown as LiveTask;

afterEach(() => {
  vi.useRealTimers();
});

describe('economyReady', () => {
  it('a ready that settles in time leaves no note and no timer behind', async () => {
    vi.useFakeTimers();
    const notes: [string, Record<string, unknown>][] = [];
    await economyReady({ ready: () => Promise.resolve() }, TASK, (e, d) => notes.push([e, d]));
    expect(notes).toEqual([]);
    // Таймер предела снят: иначе каждая задача оставляла бы живой таймер на `ECONOMY_READY_MS`.
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a ready that outlives its bound is noted late and the task goes on; the bound is readyMs, else the default', async () => {
    vi.useFakeTimers();
    const notes: [string, Record<string, unknown>][] = [];
    const never = (): Promise<void> => new Promise<void>(() => undefined);
    const own = economyReady({ ready: never, readyMs: 50 }, TASK, (e, d) => notes.push([e, d]));
    await vi.advanceTimersByTimeAsync(50);
    await own;
    expect(notes).toEqual([['economy.ready-late', { taskId: 't-1' }]]);

    notes.length = 0;
    const byDefault = economyReady({ ready: never }, TASK, (e, d) => notes.push([e, d]));
    await vi.advanceTimersByTimeAsync(ECONOMY_READY_MS - 1);
    expect(notes).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    await byDefault;
    expect(notes).toEqual([['economy.ready-late', { taskId: 't-1' }]]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a ready that throws is noted failed with its reason (an Error by message, anything else as text) and does not throw', async () => {
    const notes: [string, Record<string, unknown>][] = [];
    const note = (e: string, d: Record<string, unknown>) => notes.push([e, d]);
    await economyReady({ ready: () => Promise.reject(new Error('read failed')) }, TASK, note);
    await economyReady({ ready: () => Promise.reject('plain text') }, TASK, note);
    expect(notes).toEqual([
      ['economy.ready-failed', { taskId: 't-1', reason: 'read failed' }],
      ['economy.ready-failed', { taskId: 't-1', reason: 'plain text' }],
    ]);
  });

  it('an economy without ready, or none at all, returns at once and notes nothing', async () => {
    const notes: string[] = [];
    await economyReady(undefined, TASK, (e) => notes.push(e));
    await economyReady({}, TASK, (e) => notes.push(e));
    expect(notes).toEqual([]);
  });
});
