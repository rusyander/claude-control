import { describe, expect, it } from 'vitest';
import type { FirstPassSample, LearnedKey } from '@agentdeck/contracts/core/economy';
import { keyOf } from '../economy/learned/index.ts';
import type { LearnedTable } from '../economy/learned/index.ts';
import { learnedRingsOf, routeDemotionsOf, type DemotionTarget } from './learned-rings.ts';

/**
 * Кольца обучения по классу способности (этап 18, §5, P201): «Выученное» показывает, как идёт
 * первый проход на каждом классе по (проект, роль) — по всем рукам, окно последних проб.
 */

const key = (over: Partial<LearnedKey> = {}): LearnedKey => ({
  project: 'r1',
  stepKind: 'work',
  adapter: 'claude',
  route: 'local:own',
  model: 'qwen3',
  role: 'mechanical',
  ...over,
});

const sample = (n: number, over: Partial<FirstPassSample> = {}): FirstPassSample => ({
  sampleId: `s${n}`,
  at: n,
  passed: true,
  rung: 'qwen3',
  class: 'S',
  capability: 'light',
  ...over,
});

function tableOf(rows: [LearnedKey, FirstPassSample[]][]): LearnedTable {
  const firstPass: Record<string, FirstPassSample[]> = {};
  const firstPassKeys: Record<string, LearnedKey> = {};
  for (const [k, samples] of rows) {
    firstPass[keyOf(k)] = samples;
    firstPassKeys[keyOf(k)] = k;
  }
  return { firstPass, firstPassKeys } as unknown as LearnedTable;
}

describe('learned rings by capability class', () => {
  it('groups samples of all keys by (project, role, class) and counts passes and arms', () => {
    const table = tableOf([
      [
        key(),
        [
          sample(1),
          sample(2, { passed: false, arm: 'delegated' }),
          sample(3, { arm: 'delegated' }),
        ],
      ],
      [
        key({ model: 'qwen4' }),
        [sample(4, { passed: false }), sample(5, { capability: 'strong' })],
      ],
    ]);
    const reply = learnedRingsOf(table);
    expect(reply.window).toBe(20);
    expect(reply.rings).toEqual([
      {
        project: 'r1',
        role: 'mechanical',
        capability: 'light',
        samples: 4,
        passed: 2,
        rate: 0.5,
        arms: { ceiling: 2, lowered: 0, delegated: 2 },
        inferred: 0,
      },
      {
        project: 'r1',
        role: 'mechanical',
        capability: 'strong',
        samples: 1,
        passed: 1,
        rate: 1,
        arms: { ceiling: 1, lowered: 0, delegated: 0 },
        inferred: 0,
      },
    ]);
  });

  it('a sample without a class is not in any ring; inferred class is counted apart', () => {
    const table = tableOf([
      [key(), [sample(1, { capability: undefined }), sample(2, { capabilityBasis: 'inferred' })]],
    ]);
    const [ring] = learnedRingsOf(table).rings;
    expect(ring).toMatchObject({ samples: 1, inferred: 1 });
  });

  it('keeps the last window of samples only', () => {
    const many = Array.from({ length: 25 }, (_, i) => sample(i, { passed: i >= 5 }));
    const [ring] = learnedRingsOf(tableOf([[key(), many]])).rings;
    expect(ring).toMatchObject({ samples: 20, passed: 20, rate: 1 });
  });

  describe('route demotion judged as the step judge does (F-27)', () => {
    const PROMOTION = { threshold: 0.85, window: 20, minSamples: 8 };
    const promotionOf = () => PROMOTION;
    const target = (over: Partial<DemotionTarget> = {}): DemotionTarget => ({
      route: 'local:own',
      model: 'qwen3',
      adapter: '',
      capability: () => 'unknown',
      ...over,
    });

    it('a model with its own failing samples is demoted with its reason; a good one and other routes are not', () => {
      const failing = Array.from({ length: 10 }, (_, i) =>
        sample(i, { arm: 'delegated', passed: i < 5 }),
      );
      const passing = Array.from({ length: 10 }, (_, i) => sample(i, { arm: 'delegated' }));
      const table = tableOf([
        [key(), failing],
        [key({ model: 'good' }), passing],
        [key({ route: 'claude-login', model: 'opus' }), [sample(1, { passed: false })]],
      ]);
      const got = routeDemotionsOf(table, promotionOf, target());
      expect(got).toHaveLength(1);
      expect(got[0]).toMatchObject({
        route: 'local:own',
        model: 'qwen3',
        project: 'r1',
        role: 'mechanical',
      });
      expect(got[0]!.why).toContain('below 0.85');
      expect(got[0]!.basis).toBe('route');
      expect(routeDemotionsOf(table, promotionOf, target({ model: 'good' }))).toEqual([]);
      expect(routeDemotionsOf(table, promotionOf, target({ route: 'claude-login' }))).toEqual([]);
      expect(routeDemotionsOf(null, promotionOf, target())).toEqual([]);
    });

    it('a cold route (3 own passes, or none) with a failing class elsewhere is demoted by the class prior, as the judge does', () => {
      // Класс light на соседнем маршруте: 10 проб, 2 успешные — априор ниже порога.
      const elsewhere = Array.from({ length: 10 }, (_, i) =>
        sample(i + 100, { arm: 'delegated', passed: i < 2 }),
      );
      const own = [sample(1, { arm: 'delegated' }), sample(2, { arm: 'delegated' }), sample(3)];
      const withOwn = tableOf([
        [key({ route: 'other', model: 'x' }), elsewhere],
        [key({ adapter: 'qwen' }), own],
      ]);
      const cold = tableOf([[key({ route: 'other', model: 'x' }), elsewhere]]);
      for (const table of [withOwn, cold]) {
        const got = routeDemotionsOf(table, promotionOf, target({ capability: () => 'light' }));
        expect(got).toHaveLength(1);
        expect(got[0]!.why).toContain('(light capability prior)');
        expect(got[0]!.basis).toBe('capability');
        // Класс не назван — априора нет, холодный маршрут не судится.
        expect(routeDemotionsOf(table, promotionOf, target())).toEqual([]);
      }
    });

    it('the project window decides: the same samples are judged by each project promotion', () => {
      const failing = Array.from({ length: 10 }, (_, i) =>
        sample(i, { arm: 'delegated', passed: i < 5 }),
      );
      const table = tableOf([[key(), failing]]);
      const lax = () => ({ threshold: 0.4, window: 20, minSamples: 8 });
      expect(routeDemotionsOf(table, lax, target())).toEqual([]);
      expect(routeDemotionsOf(table, promotionOf, target())).toHaveLength(1);
    });

    it('F-180: one route and model run by two CLIs give one row per (project, role), not one per CLI', () => {
      const failing = Array.from({ length: 10 }, (_, i) =>
        sample(i, { arm: 'delegated', passed: i < 5 }),
      );
      const table = tableOf([
        [key({ adapter: 'claude' }), failing],
        [key({ adapter: 'codex' }), failing],
      ]);
      const got = routeDemotionsOf(table, promotionOf, target());
      expect(got.map((d) => [d.project, d.role])).toEqual([['r1', 'mechanical']]);
    });

    it('F-181: a route judged under a named CLI still sees the probes of the other CLI that ran the model', () => {
      const failing = Array.from({ length: 10 }, (_, i) =>
        sample(i, { arm: 'delegated', passed: i < 5 }),
      );
      // Ключ API ходит любым CLI: экран назвал claude, а шаги шли под codex.
      const table = tableOf([[key({ adapter: 'codex' }), failing]]);
      const got = routeDemotionsOf(table, promotionOf, target({ adapter: 'claude' }));
      expect(got).toHaveLength(1);
      expect(got[0]!.why).toContain('below 0.85');
    });

    it('one row per (project, role): keys differing only by step kind do not repeat the reason', () => {
      const failing = Array.from({ length: 10 }, (_, i) =>
        sample(i, { arm: 'delegated', passed: i < 5 }),
      );
      const table = tableOf([
        [key(), failing],
        [key({ stepKind: 'review' }), failing],
      ]);
      expect(routeDemotionsOf(table, promotionOf, target())).toHaveLength(1);
    });
  });

  it('a project filter drops other projects; no table means no rings', () => {
    const table = tableOf([
      [key(), [sample(1)]],
      [key({ project: 'r2' }), [sample(2)]],
    ]);
    expect(learnedRingsOf(table, 'r2').rings.map((r) => r.project)).toEqual(['r2']);
    expect(learnedRingsOf(null).rings).toEqual([]);
  });
});
