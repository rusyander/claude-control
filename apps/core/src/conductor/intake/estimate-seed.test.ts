import type { EstimateFields } from '@agentdeck/contracts/core/estimate';
import type { LeadSection } from '@agentdeck/contracts/core/lead';
import { describe, expect, it } from 'vitest';
import { leadEstimate } from './estimate-seed.ts';

/**
 * Закрепление слияния планов при создании (F-109): по набору задачи, а не по записи настройки.
 * Планировщик из настройки, который в набор не вошёл (вход самого D, CLI пропал из PATH),
 * кандидатов не даёт — `lead.fusion` не пишется, ответ оценки без строки слияния.
 */

const D = {
  adapter: 'claude',
  route: { kind: 'cli-login' as const, id: 'cli-login:claude' },
  modelPattern: '*',
};
const QWEN = {
  adapter: 'qwen',
  route: { kind: 'cli-login' as const, id: 'cli-login:qwen' },
  modelPattern: '*',
  roles: ['plan' as const],
};

const section = {
  defaults: { fusion: { enabled: true, planners: [{ adapter: 'qwen' }] } },
} as unknown as LeadSection;

const fields = { request: 'do the thing', scenario: 'lead' } as unknown as EstimateFields;

function pinnedLead(routes: readonly (typeof D)[], defaultAdapter: string) {
  const got = leadEstimate(fields, { id: 'lead', version: 2 }, (t) => t, { section });
  if (got.kind !== 'lead') throw new Error(`not a lead estimate: ${JSON.stringify(got)}`);
  return got.seed.created?.([{ repoKey: 'r1' } as never], { routes, defaultAdapter })?.lead;
}

describe('leadEstimate seed: fusion is pinned by the task set (F-109)', () => {
  it('a planner of the set → fusion is pinned', () => {
    expect(pinnedLead([D, QWEN], 'claude')).toMatchObject({ fusion: true });
  });

  it('the written planner is not in the set (only the login of D) → no fusion pin', () => {
    expect(pinnedLead([D], 'claude')?.fusion).toBeUndefined();
  });

  it('the set holds the planner CLI as D itself → no candidate, no fusion pin', () => {
    expect(pinnedLead([D, QWEN], 'qwen')?.fusion).toBeUndefined();
  });
});
