import type { JournalLine } from '@agentdeck/contracts/core/journal';
import { describe, expect, it } from 'vitest';
import type { LiveTask } from '../../journal/resume.ts';
import { trippedBefore } from './split.ts';

/**
 * F-134: поимка растяжкой на шаге родителя не помечает дочерние шаги передачи той же единицы — кусок
 * судится по своему диффу; поимка на самом куске судит только его повторы, шаг родителя ею не помечен.
 */

const state = {
  steps: {
    sWork: { stepDefId: 'work' },
    sPiece: { stepDefId: 'hand-off-1' },
  },
  handOffs: { h1: { defId: 'hand-off-1' }, h2: { defId: 'hand-off-2' } },
} as unknown as LiveTask['state'];

const caughtAt = (stepId: string): JournalLine[] => [
  {
    kind: 'signal',
    unitId: 'u1',
    stepId,
    data: { signal: 'step-red', subject: 'tripwire' },
  } as unknown as JournalLine,
];

describe('F-134: whom a tripwire catch marks', () => {
  it('a catch on the parent step marks the parent redo and review, not the hand-off children', () => {
    const lines = caughtAt('sWork');
    expect(trippedBefore(state, lines, 'u1', 'work')).toBe(true);
    expect(trippedBefore(state, lines, 'u1', 'review')).toBe(true);
    expect(trippedBefore(state, lines, 'u1', 'hand-off-1')).toBe(false);
    expect(trippedBefore(state, lines, 'u1', 'hand-off-2')).toBe(false);
  });

  it('a catch on a piece marks only retries of that piece (F-16 pair)', () => {
    const lines = caughtAt('sPiece');
    expect(trippedBefore(state, lines, 'u1', 'hand-off-1')).toBe(true);
    expect(trippedBefore(state, lines, 'u1', 'hand-off-2')).toBe(false);
    expect(trippedBefore(state, lines, 'u1', 'work')).toBe(false);
  });

  it('a catch of another unit or another signal marks nothing', () => {
    expect(trippedBefore(state, caughtAt('sWork'), 'u2', 'work')).toBe(false);
    const other = [
      { kind: 'signal', unitId: 'u1', stepId: 'sWork', data: { signal: 'step-red', subject: 'x' } },
    ] as unknown as JournalLine[];
    expect(trippedBefore(state, other, 'u1', 'work')).toBe(false);
  });
});
