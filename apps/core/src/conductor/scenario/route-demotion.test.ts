import type { LearnedKey } from '@agentdeck/contracts/core/economy';
import type { LeadRole, Promotion } from '@agentdeck/contracts/core/lead';
import { describe, expect, it } from 'vitest';
import { learnFrom, type JournalSamples } from '../../economy/learned/index.ts';
import { delegateLabelOf, type DelegateOption } from '../../economy/tier-delegate.ts';
import type { TierInput } from '../../economy/tier.types.ts';
import { delegateDemotionsOf } from './route-demotion.ts';

/**
 * Ключ разжалования делегата (этап 18, §3.7, P201) — проект и роль ЗАПУСКА, а не зашитые: провалы
 * другого проекта или другой роли делегата не снимают. Чистая функция `delegateDemotionsOf` над
 * настоящей таблицей выученного (`learnFrom`) и настоящим судом `delegateDemotionOf`; пробы лежат
 * только под (r1, mechanical), так что другой проект или другая роль запуска обязаны оставить
 * делегата (варьируются эти два поля ключа; других полей у ключа запуска нет).
 */

const PROMOTION: Promotion = { threshold: 0.85, window: 20, minSamples: 8 };
const MODEL = 'qwen-coder';
const OPTION: DelegateOption = {
  route: {
    adapter: 'claude',
    route: { kind: 'local', id: 'local:own' },
    modelPattern: MODEL,
    roles: ['mechanical'],
  },
  model: MODEL,
  capability: 'unknown',
  unnamed: false,
};
const LABEL = delegateLabelOf(OPTION.route);

const KEY: LearnedKey = {
  project: 'r1',
  stepKind: 'work',
  adapter: 'claude',
  route: 'local:own',
  model: MODEL,
  role: 'mechanical' as LeadRole,
};

/** 8 первых проходов из 20 (0.4 < 0.85) под ключом (r1, mechanical) на руке делегата. */
const LOW = 'PPPPPPPPFFFFFFFFFFFF';

function samplesOf(pattern: string): JournalSamples {
  return {
    steps: [...pattern].map((c, i) => ({
      key: KEY,
      tokens: 10_000,
      activeMs: 0,
      turns: 0,
      outcome: c === 'P' ? ('done' as const) : ('failed' as const),
      lowered: false,
      firstPass: {
        sampleId: `s-${i}`,
        at: i,
        passed: c === 'P',
        rung: `${MODEL}·x`,
        class: null,
        arm: 'delegated' as const,
        capability: 'standard' as const,
        capabilityBasis: 'recorded' as const,
      },
    })),
    task: {
      taskId: 't-r1',
      projects: ['r1'],
      scenarioId: null,
      tokens: 0,
      activeMs: 0,
      outcome: 'done',
    },
    toolMs: {},
  };
}

const TABLE = learnFrom([samplesOf(LOW)]);

type Facts = Parameters<typeof delegateDemotionsOf>[3];
const factsOf = (role: LeadRole | null): Facts =>
  ({
    role,
    contractComplete: true,
    risk: { tier: 'R0', unknown: false, reasons: ['text only (docs): R0'] },
    checkCovered: true,
    taskClass: 'S',
  }) as unknown as Facts;

const inputOf = (project: string | null): TierInput => ({ project }) as unknown as TierInput;

const demotions = (
  over: { project?: string | null; role?: LeadRole | null; table?: typeof TABLE | null } = {},
) =>
  delegateDemotionsOf(
    over.table === undefined ? TABLE : over.table,
    inputOf(over.project === undefined ? 'r1' : over.project),
    [OPTION],
    factsOf(over.role === undefined ? ('mechanical' as LeadRole) : over.role),
    PROMOTION,
  );

describe('stage 18 P201 route demotion: the key is the project and the role of the run', () => {
  it('(a) samples only under r1, the run is in r2: the delegate is kept', () => {
    expect(demotions({ project: 'r2' })).toBeUndefined();
  });

  it('(b) the same samples, the run is in r1: the delegate is demoted with the named reason', () => {
    expect(demotions({ project: 'r1' })).toEqual({
      [LABEL]: `${MODEL} on claude/local:own: first pass 8/20 for mechanical in r1, below 0.85`,
    });
  });

  it('(c) samples under mechanical, the run piece is implement: the delegate is kept', () => {
    expect(demotions({ role: 'implement' as LeadRole })).toBeUndefined();
  });

  it('(d) no project of the run, no role, or no table: nothing is judged', () => {
    expect(demotions({ project: null })).toBeUndefined();
    expect(demotions({ role: null })).toBeUndefined();
    expect(demotions({ table: null })).toBeUndefined();
  });
});
