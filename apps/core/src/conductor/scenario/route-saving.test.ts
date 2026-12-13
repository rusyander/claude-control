import type { FirstPassSample, LearnedKey } from '@agentdeck/contracts/core/economy';
import { describe, expect, it } from 'vitest';
import { keyOf, kindKeyOf, type LearnedTable } from '../../economy/learned/index.ts';
import type { DelegateOption } from '../../economy/tier-delegate.ts';
import type { TierDecision, TierInput } from '../../economy/tier.types.ts';
import { expectedSavingOf } from './route-saving.ts';

/**
 * Ожидаемая экономия куска (этап 18, P225): верх D по выученному (p90 токенов ключа верхнего
 * выбора) минус повтор (доля провалов первого прохода делегата × верх D) — правило счёта экономии
 * `savingOf`. Делегат с окном, холодный делегат, ключ без проб — оценки нет (`null`).
 */

const TOP_KEY: LearnedKey = {
  project: 'r1',
  stepKind: 'work',
  adapter: 'claude',
  route: 'cli-login:claude',
  model: 'opus',
  role: 'mechanical',
};
const OWN_KEY: LearnedKey = { ...TOP_KEY, route: 'local:own', model: 'qwen-coder' };
/** Другой маршрут того же проекта и роли: его пробы — совокупность класса для холодного делегата. */
const PEER_KEY: LearnedKey = { ...TOP_KEY, route: 'local:peer', model: 'qwen-other' };

const sample = (i: number, passed: boolean): FirstPassSample => ({
  sampleId: `d${i}`,
  at: i,
  passed,
  rung: 'qwen-coder·cli default',
  class: null,
  arm: 'delegated',
});

const STATS = {
  runs: 5,
  failures: 0,
  loweredFailures: 0,
  p90Tokens: 1000,
  p90Minutes: 1,
  medianTurns: 1,
};

function table(delegateRing: FirstPassSample[], stats = true): LearnedTable {
  return {
    byKey: stats ? { [keyOf(TOP_KEY)]: STATS } : {},
    byKind: {},
    tasks: [],
    skipped: 0,
    firstPass: { [keyOf(OWN_KEY)]: delegateRing },
    firstPassKeys: { [keyOf(OWN_KEY)]: OWN_KEY },
  } as LearnedTable;
}

const own = (kind: 'local' | 'cli-login'): DelegateOption => ({
  route: { adapter: 'claude', route: { kind, id: 'local:own' }, modelPattern: 'qwen-coder' },
  model: 'qwen-coder',
  capability: 'standard',
  unnamed: false,
});

const top = { learnedKey: TOP_KEY } as Extract<TierDecision, { ok: true }>;
const input = { unitId: 'u1' } as TierInput;
const ring = Array.from({ length: 8 }, (_, i) => sample(i, i < 6));

describe('expected saving of a piece from the learned table (stage 18, P225)', () => {
  it('offline delegate with a judged ring: top p90 1000 − redo (2/8 failed × 1000 = 250) = 750', () => {
    expect(expectedSavingOf(table(ring), input, top, [own('local')], 'mechanical')).toBe(750);
  });

  it('no estimate: a delegate with a window, a ring under the sample minimum, a top key with no runs, no table', () => {
    expect(expectedSavingOf(table(ring), input, top, [own('cli-login')], 'mechanical')).toBeNull();
    expect(
      expectedSavingOf(table(ring.slice(0, 3)), input, top, [own('local')], 'mechanical'),
    ).toBeNull();
    // Граница минимума выборки (F-281): 7 из 8 — ещё не оценка; 8 даёт её (первый тест).
    expect(
      expectedSavingOf(table(ring.slice(0, 7)), input, top, [own('local')], 'mechanical'),
    ).toBeNull();
    expect(
      expectedSavingOf(table(ring, false), input, top, [own('local')], 'mechanical'),
    ).toBeNull();
    expect(expectedSavingOf(null, input, top, [own('local')], 'mechanical')).toBeNull();
  });

  it('F-51 the key stats win over the kind stats, the kind stats stand in when the key has none, a key with 0 runs is no estimate', () => {
    const kindOnly = {
      ...table(ring, false),
      byKind: { [kindKeyOf(TOP_KEY)]: STATS },
    } as LearnedTable;
    expect(expectedSavingOf(kindOnly, input, top, [own('local')], 'mechanical')).toBe(750);
    const both = {
      ...table(ring),
      byKind: { [kindKeyOf(TOP_KEY)]: { ...STATS, p90Tokens: 4000 } },
    } as LearnedTable;
    expect(expectedSavingOf(both, input, top, [own('local')], 'mechanical')).toBe(750);
    const empty = {
      ...table(ring),
      byKey: { [keyOf(TOP_KEY)]: { ...STATS, runs: 0 } },
    } as LearnedTable;
    expect(expectedSavingOf(empty, input, top, [own('local')], 'mechanical')).toBeNull();
  });

  it('F-51 a delegate with no ring of its own is judged by the prior of its capability class: 8/10 passed → 1000 − 200 = 800; a class the delegate does not have finds none', () => {
    const prior = (capability: 'standard' | 'strong', passedOf: number) =>
      Array.from({ length: 10 }, (_, i) => ({
        ...sample(i, i < passedOf),
        capability,
        difficulty: 'trivial' as const,
      }));
    const cold = (samples: FirstPassSample[]) =>
      ({
        ...table([]),
        firstPass: { [keyOf(PEER_KEY)]: samples },
        firstPassKeys: { [keyOf(PEER_KEY)]: PEER_KEY },
      }) as LearnedTable;
    expect(
      expectedSavingOf(cold(prior('standard', 8)), input, top, [own('local')], 'mechanical'),
    ).toBe(800);
    expect(
      expectedSavingOf(cold(prior('strong', 8)), input, top, [own('local')], 'mechanical'),
    ).toBeNull();
    // Все пробы провалены: оценка есть и равна нулю (не «нет оценки»).
    expect(
      expectedSavingOf(cold(prior('standard', 0)), input, top, [own('local')], 'mechanical'),
    ).toBe(0);
  });

  it('F-52 the class prior is read at the difficulty of the piece, as the demotion reads it: a prior of hard pieces says nothing about a trivial one', () => {
    const hardPrior = Array.from({ length: 10 }, (_, i) => ({
      ...sample(i, false),
      capability: 'standard' as const,
      difficulty: 'hard' as const,
    }));
    const cold = {
      ...table([]),
      firstPass: { [keyOf(PEER_KEY)]: hardPrior },
      firstPassKeys: { [keyOf(PEER_KEY)]: PEER_KEY },
    } as LearnedTable;
    const at = (difficulty?: 'trivial' | 'routine' | 'hard') =>
      expectedSavingOf(cold, input, top, [own('local')], 'mechanical', undefined, difficulty);
    expect(at('trivial')).toBeNull();
    expect(at('routine')).toBeNull();
    expect(at('hard')).toBe(0);
    // F-297: без трудности — по любой, как раньше: прежний прайор «трудных» читается и тут.
    expect(at()).toBe(0);
  });
});
