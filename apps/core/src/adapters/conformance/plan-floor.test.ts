import {
  EFFORT_NEVER as PROVIDERS_NEVER,
  EFFORT_RAISE_CAP as PROVIDERS_CAP,
} from '@agentdeck/providers/ladder';
import { describe, expect, it } from 'vitest';
import { laddersOf } from '../../bootstrap/economy-wiring/ladders.ts';
import { EFFORT_NEVER, EFFORT_RAISE_CAP, topEffort } from '../../economy/tier-ladder.ts';
import { createAdapterRegistry } from '../index.ts';

/**
 * Пол плана каждого переходника (P213) сверяется с судом ядра: усилие пола — ровно то высшее,
 * которое суд выбирает сам (`topEffort`), модели пола — ступени своей лестницы или `null`. Ядро
 * держит свои копии слов усилия (слой экономики не читает `@agentdeck/providers`, depcruise) —
 * они равны объявленным в providers, расхождение красное здесь.
 */

describe('plan floor conformance: every adapter ladder against the core tier judge', () => {
  it('the core effort words equal the providers ones (single meaning, two copies by the layer rule)', () => {
    expect([EFFORT_RAISE_CAP, EFFORT_NEVER]).toEqual([PROVIDERS_CAP, PROVIDERS_NEVER]);
  });

  it('every ladder carries a floor whose effort is topEffort and whose models are rungs or null', () => {
    const ladders = laddersOf(createAdapterRegistry());
    const rows = Object.entries(ladders).map(([id, ladder]) => {
      const floor = ladder.planFloor;
      expect(floor, id).toBeDefined();
      expect(floor?.effort, id).toBe(topEffort(ladder));
      for (const model of [floor?.standard ?? null, floor?.strongest ?? null])
        if (model !== null) expect(ladder.models, id).toContain(model);
      return [id, floor?.standard, floor?.strongest, floor?.effort];
    });
    expect(rows).toEqual([
      ['claude', 'opus', 'fable', 'xhigh'],
      ['codex', null, null, 'high'],
    ]);
  });
});
