import { describe, expect, it } from 'vitest';
import type { LiveTask } from '../../journal/resume.ts';
import type { SeatPort } from '../schedule/schedule.types.ts';
import { endSession, type PerformCtx } from './moves.ts';

/**
 * Снятие сессии шага (`endSession`): уже снятую сессию хост второй раз не снимает, а место сеанса
 * возвращается и без живой сессии — шаг мог получить место и упасть до её открытия. Мутанты
 * `mustfail` (23.11.2026) убирали и проверку `ended`, и возврат места, а тесты оставались зелёными.
 * Настоящий `endSession` и настоящий `dropSeat`; подделаны только хост (запись снятий) и порт мест.
 *
 * @covers conductor/run/moves.ts
 */

function stand(live: { sessionId: string; ended: boolean } | null, withSeats = true) {
  const ends: { sessionId: string; mode: string }[] = [];
  const released: { stepId: string; why: string }[] = [];
  const seats = {
    release: (_taskId: string, stepId: string, why: string) => released.push({ stepId, why }),
  } as unknown as SeatPort;
  const map = new Map(live ? [['st1', live]] : []);
  const ctx = {
    task: { taskId: 't1' } as unknown as LiveTask,
    live: map,
    deps: {
      sessions: {
        end: (sessionId: string, mode: string) => {
          ends.push({ sessionId, mode });
          return Promise.resolve();
        },
      },
      ...(withSeats ? { allocator: seats } : {}),
    },
  } as unknown as PerformCtx;
  return { ctx, ends, released, map };
}

describe('endSession', () => {
  it('a live session is ended in the asked mode, leaves the map and returns its seat with the mode named', async () => {
    const { ctx, ends, released, map } = stand({ sessionId: 's1', ended: false });
    await endSession(ctx, 'st1', 'tree');
    expect(ends).toEqual([{ sessionId: 's1', mode: 'tree' }]);
    expect(map.has('st1')).toBe(false);
    expect(released).toEqual([{ stepId: 'st1', why: 'session end (tree)' }]);
  });

  it('a session that has already ended on its own is not ended a second time, the seat still returns', async () => {
    const { ctx, ends, released, map } = stand({ sessionId: 's1', ended: true });
    await endSession(ctx, 'st1', 'soft');
    expect(ends).toEqual([]);
    expect(map.has('st1')).toBe(false);
    expect(released).toEqual([{ stepId: 'st1', why: 'session end (soft)' }]);
  });

  it('a step with no live session still returns its seat', async () => {
    const { ctx, ends, released } = stand(null);
    await endSession(ctx, 'st1', 'tree');
    expect(ends).toEqual([]);
    expect(released).toEqual([{ stepId: 'st1', why: 'session end (tree)' }]);
  });

  it('with no seat port nothing is returned and nothing throws', async () => {
    const { ctx, ends, released } = stand({ sessionId: 's1', ended: false }, false);
    await endSession(ctx, 'st1', 'soft');
    expect(ends).toEqual([{ sessionId: 's1', mode: 'soft' }]);
    expect(released).toEqual([]);
  });
});
