import type { EstimateFields } from '@agentdeck/contracts/core/estimate';
import type { LeadSection } from '@agentdeck/contracts/core/lead';
import { describe, expect, it } from 'vitest';
import { leadEstimate } from './estimate-seed.ts';
import { seedWithGroup } from './group.ts';

/**
 * Посев задачи группы (P231, F-63): обёртка добавляет `groupId`, но набор задачи едет к посеву приёма
 * дальше — слияние закрепляется по набору, как у одиночной задачи, а не по записи настройки.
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

function groupLead(routes: readonly (typeof D)[]) {
  const got = leadEstimate(fields, { id: 'lead', version: 2 }, (t) => t, { section });
  if (got.kind !== 'lead') throw new Error(`not a lead estimate: ${JSON.stringify(got)}`);
  return seedWithGroup(got.seed, 'grp-1').created?.([{ repoKey: 'r1' } as never], {
    routes,
    defaultAdapter: 'claude',
  });
}

describe('seedWithGroup: the task set reaches the intake seed (F-63)', () => {
  it('no planner in the set: the group item pins no fusion, as a single task does; the group id stays', () => {
    const created = groupLead([D]);
    expect(created?.groupId).toBe('grp-1');
    expect(created?.lead?.fusion).toBeUndefined();
  });

  it('a planner in the set: the group item pins the fusion', () => {
    const created = groupLead([D, QWEN]);
    expect(created?.groupId).toBe('grp-1');
    expect(created?.lead?.fusion).toBe(true);
  });
});
