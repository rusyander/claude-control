import { describe, expect, it } from 'vitest';
import type { LiveTask } from '../../journal/resume.ts';
import type { TaskRelease } from '../session-road.ts';
import { IDLE_RETRY_FIRST_MS, IDLE_RETRY_MAX_MS, xlIdleRelease } from './xl-idle.ts';

/**
 * Отпуск аренды ждущего родителя XL (P11): неудача не отмечается сделанной — иначе слот своей
 * модели оставался за родителем до его конца, и дети снова ждали место (ревью P11, ⚪2).
 */
const task = { taskId: 't-parent' } as LiveTask;
const LEAK: TaskRelease = {
  verified: [],
  leaks: [{ rid: 'r1', reason: 'vram not back' }],
  unread: [],
};
const CLEAN: TaskRelease = { verified: [{ rid: 'r1', fact: 'vram back' }], leaks: [], unread: [] };

function harness(outcomes: (TaskRelease | Error)[]) {
  let clock = 1_000;
  const calls: number[] = [];
  const notes: string[] = [];
  const idle = xlIdleRelease(
    {
      releaseLeases: async () => {
        calls.push(clock);
        const next = outcomes.shift() ?? CLEAN;
        if (next instanceof Error) throw next;
        return next;
      },
    },
    (event) => notes.push(event),
    () => clock,
  );
  return { idle, calls, notes, advance: (ms: number) => (clock += ms) };
}

describe('xlIdleRelease retries a failed or leaked idle release', () => {
  it('a leak is retried after the first pause, a clean release is never repeated', async () => {
    const h = harness([LEAK, CLEAN]);
    await h.idle(task);
    await h.idle(task); // inside the pause: no second call
    expect(h.calls).toHaveLength(1);
    h.advance(IDLE_RETRY_FIRST_MS);
    await h.idle(task);
    expect(h.calls).toHaveLength(2);
    h.advance(IDLE_RETRY_MAX_MS);
    await h.idle(task);
    expect(h.calls).toHaveLength(2);
    expect(h.notes).toEqual(['xl.parent-lease-leaks']);
  });

  it('a road failure is retried with a doubling pause capped at the maximum', async () => {
    const fails = Array.from({ length: 8 }, () => new Error('route gone'));
    const h = harness(fails);
    const gaps: number[] = [];
    let last = 0;
    await h.idle(task);
    for (let step = 0; step < 7; step += 1) {
      const before = h.calls.length;
      while (h.calls.length === before) {
        h.advance(1_000);
        await h.idle(task);
      }
      gaps.push(h.calls.at(-1)! - (h.calls.at(-2) ?? last));
      last = h.calls.at(-1)!;
    }
    expect(gaps).toEqual([10_000, 20_000, 40_000, 80_000, 160_000, 300_000, 300_000]);
    expect(h.notes.every((n) => n === 'xl.parent-lease-failed')).toBe(true);
  });

  it('a call while a release is in flight does not start a second release', async () => {
    let finish: (value: TaskRelease) => void = () => undefined;
    const calls: string[] = [];
    const idle = xlIdleRelease(
      {
        releaseLeases: () => {
          calls.push('call');
          return new Promise<TaskRelease>((done) => (finish = done));
        },
      },
      () => undefined,
      () => 0,
    );
    const first = idle(task);
    await idle(task);
    finish(CLEAN);
    await first;
    await idle(task);
    expect(calls).toEqual(['call']);
  });
});
