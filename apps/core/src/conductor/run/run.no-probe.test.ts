import type { FirstPassSample, LearnedKey } from '@agentdeck/contracts/core/economy';
import { describe, expect, it } from 'vitest';
import { keyOf } from '../../economy/learned/derive.ts';
import type { LoweringQuery } from '../../economy/learned/learned.types.ts';
import type { LearnedTable } from '../../economy/learned/index.ts';
import type { LiveTask } from '../../journal/resume.ts';
import { withoutProbe } from './__fixtures__/no-probe.ts';
import type { RunEconomy } from './run.types.ts';

/**
 * `withoutProbe` (F-152): стенд без жребия держит единицу на потолке только там, где жребий случаен.
 * Удержание `lowered-default` (10 % единиц по хешу случайных идентификаторов задачи) такое же
 * случайное, как проба: тест про выученное понижение краснел бы раз в десять прогонов.
 */

const KEY: LearnedKey = {
  project: 'r1',
  stepKind: 'work',
  adapter: 'claude',
  route: 'cli-login:claude',
  model: 'opus',
  role: 'implement',
} as LearnedKey;

const QUERY: LoweringQuery = {
  key: KEY,
  workKind: 'code-logic',
  riskTier: 'R1',
  class: null,
  lowerTo: { model: 'sonnet', capability: 'strong' },
  ceilingHuman: false,
  promotionRungs: 0,
} as LoweringQuery;

const clean = (i: number): FirstPassSample => ({
  sampleId: `s${i}`,
  at: i,
  passed: true,
  rung: 'sonnet·high',
  class: null,
  arm: 'lowered',
  workKind: 'code-logic',
  riskTier: 'R1',
  served: 'sonnet',
  cliVersion: '1',
});

const economyOver = (table: LearnedTable | null): RunEconomy => ({
  windows: () => [],
  routingEnv: () => ({ windows: [], learned: () => table }),
});

const lowering = (economy: RunEconomy, q: LoweringQuery) =>
  economy.routingEnv!({ taskId: 't' } as unknown as LiveTask).tier!.learnedLowering!(q);

describe('withoutProbe: the stand lottery is closed in both its random hands (F-152)', () => {
  it('twelve clean lowered probes: lowered-default, and its holdout share is 0 — every unit is lowered', () => {
    const table = { firstPass: { [keyOf(KEY)]: Array.from({ length: 12 }, (_, i) => clean(i)) } };
    const out = lowering(withoutProbe(economyOver(table as unknown as LearnedTable)), QUERY)!;
    expect(out.state).toBe('lowered-default');
    expect(out.holdout).toBe(0);
  });

  it('a cold key stays probing with probe share 0', () => {
    const out = lowering(withoutProbe(economyOver(null)), QUERY)!;
    expect(out.state).toBe('probing');
    expect(out.probeShare).toBe(0);
  });
});
