import { describe, expect, it } from 'vitest';
import type { JournalLine } from '@agentdeck/contracts/core/journal';
import { routeFailuresOf, TURN_ROUTE_FAILED_SIGNAL } from './route-failures.ts';

/** Счёт сбоев маршрута подряд по журналу (новое ядро после перезапуска). */
const line = (kind: string, stepId: string, data: Record<string, unknown> = {}) =>
  ({ kind, stepId, data: { stepId, ...data } }) as unknown as JournalLine;
const failed = (stepId: string) => line('signal', stepId, { signal: TURN_ROUTE_FAILED_SIGNAL });

describe('routeFailuresOf', () => {
  it('counts the trailing turn-route-failed lines of the step since its start', () => {
    const lines = [line('step.started', 'a'), failed('a'), failed('b'), failed('a')];
    expect(routeFailuresOf(lines, 'a')).toBe(2);
    expect(routeFailuresOf(lines, 'b')).toBe(1);
    expect(routeFailuresOf(lines, 'c')).toBe(0);
  });

  it.each(['step.reminded', 'step.claimed', 'message.delivered', 'step.started'])(
    'a clean boundary (%s) of the same step restarts the count; another step boundary does not',
    (kind) => {
      const lines = [failed('a'), failed('a'), line(kind, 'a'), failed('a'), line(kind, 'b')];
      expect(routeFailuresOf(lines, 'a')).toBe(1);
    },
  );

  it('other signals of the step neither count nor reset', () => {
    const lines = [failed('a'), line('signal', 'a', { signal: 'keep-warm' }), failed('a')];
    expect(routeFailuresOf(lines, 'a')).toBe(2);
  });
});
