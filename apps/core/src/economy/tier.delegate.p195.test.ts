import { LEAD_ROLES, type LeadRole } from '@agentdeck/contracts/core/lead';
import type { DelegationDecision } from '@agentdeck/contracts/core/capability';
import { describe, expect, it } from 'vitest';
import { createClaudeAdapter } from '../adapters/claude/claude.ts';
import { capabilitiesOf } from '../bootstrap/economy-wiring/capabilities.ts';
import { grantFilter, grants, rolesOf } from './route-grants.ts';
import { decideTier } from './tier.ts';
import type { AllowedRoute, TierInput, TierLadder } from './tier.types.ts';

/**
 * P195 (этап 18, §3.1): роли ведущего — разбор (`intake`), разведка (`recon`), план (`plan`),
 * ревью (`review`), сведение (`integrate`) — никогда не уходят с D. Держит их не суд `delegate`
 * (он не зовётся), а сам выбор маршрута: даже ПОДДЕЛАННЫЙ вердикт `delegate` и запись со всеми
 * ролями, какие она может назвать, не берут делегата для этих ролей. Реализация и механика —
 * единственные роли, которые запись вправе отдать.
 */

const TASK = '01920000-0000-7000-8000-0000000000a1';
const UNIT = '01920000-0000-7000-8000-0000000000b1';
const STEP = '01920000-0000-7000-8000-0000000000c1';
const CLAUDE: TierLadder = {
  models: ['haiku', 'sonnet', 'opus', 'fable'],
  aliases: [['claude-haiku'], ['claude-sonnet'], ['claude-opus'], ['claude-fable']],
  efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
  autoCeiling: 'opus',
};
const D: AllowedRoute = {
  adapter: 'claude',
  route: { kind: 'cli-login', id: 'cli-login:claude' },
  modelPattern: '*',
};
/** Делегат с самыми широкими ролями, какие запись вообще может назвать. */
const OWN_WIDE: AllowedRoute = {
  adapter: 'claude',
  route: { kind: 'local', id: 'local:own' },
  modelPattern: 'qwen-coder',
  roles: ['mechanical', 'implement', 'cross-review'],
};
const FORGED: DelegationDecision = {
  verdict: 'delegate',
  difficulty: 'trivial',
  floor: 'light',
  reasons: ['forged: a delegate verdict where the court is never called'],
  signals: {},
};
const input = (over: Partial<TierInput> = {}): TierInput => ({
  taskId: TASK,
  unitId: UNIT,
  stepId: STEP,
  stepModel: { tier: 'ceiling' },
  allowed: [D, OWN_WIDE],
  ceiling: 'opus',
  overrides: [],
  stepKind: 'implement',
  role: 'mechanical',
  defaultAdapter: 'claude',
  ladders: { claude: CLAUDE },
  capabilities: capabilitiesOf({ all: () => [createClaudeAdapter()] }),
  routeCapabilities: { 'local:own': { 'qwen-coder': 'frontier' } },
  ...over,
});

const LEAD_ONLY: readonly LeadRole[] = LEAD_ROLES.filter(
  (r) => r !== 'mechanical' && r !== 'implement',
);
const KIND_OF: Record<LeadRole, string> = {
  intake: 'intake',
  recon: 'recon',
  plan: 'plan',
  implement: 'implement',
  mechanical: 'implement',
  review: 'review',
  integrate: 'integrate',
};

describe('stage 18 P195: lead roles never leave D, even under a forged delegate verdict', () => {
  it('the role split is the one the property names: five lead roles, two delegable', () => {
    expect([...LEAD_ONLY].sort()).toEqual(['intake', 'integrate', 'plan', 'recon', 'review']);
  });

  it.each(LEAD_ONLY)(
    'role %s: the delegate stays out of the pick, the result is D with no delegation record',
    (role) => {
      const got = decideTier(input({ role, stepKind: KIND_OF[role], delegation: FORGED }));
      expect(got.ok).toBe(true);
      if (!got.ok) return;
      expect(got.route.id).toBe('cli-login:claude');
      expect(got.delegation?.delegated ?? false).toBe(false);
      expect(got.sources.adapter).not.toBe('delegate');
    },
  );

  it.each(LEAD_ONLY)(
    'role %s: the grant filter lists the wide delegate as ungranted, never as a delegate',
    (role) => {
      const split = grantFilter(
        { overrides: [], defaultAdapter: 'claude', role, stepKind: KIND_OF[role] },
        [D, OWN_WIDE],
        { taskId: TASK, unitId: UNIT, stepId: STEP },
        (r) => r.route.id,
      );
      expect(split.delegates).toEqual([]);
      expect(split.granted.map((r) => r.route.id)).toEqual(['cli-login:claude']);
      expect(split.ungranted.map((r) => r.route.id)).toEqual(['local:own']);
    },
  );

  it('control: the same wide entry IS a delegate for mechanical and implement under a delegate verdict', () => {
    for (const role of ['mechanical', 'implement'] as const) {
      const got = decideTier(input({ role, stepKind: 'implement', delegation: FORGED }));
      expect(got.ok && got.route.id, role).toBe('local:own');
      expect(got.ok && got.delegation?.delegated, role).toBe(true);
    }
  });

  it('grants(): no role list lets an entry take a lead step, for any default provider', () => {
    for (const roles of [
      ['mechanical'],
      ['implement'],
      ['cross-review'],
      ['mechanical', 'implement', 'cross-review'],
    ] as const) {
      const entry: AllowedRoute = { ...OWN_WIDE, roles: [...roles] };
      expect(grants(entry, 'claude', 'lead'), roles.join()).toBe(false);
      expect(rolesOf(entry, 'claude')).toEqual(roles);
    }
    // Запись без ролей на провайдере по умолчанию — все роли; на чужом — только второе ревью.
    expect(grants({ ...D }, 'claude', 'lead')).toBe(true);
    expect(grants({ ...D, adapter: 'qwen' }, 'claude', 'lead')).toBe(false);
  });
});
