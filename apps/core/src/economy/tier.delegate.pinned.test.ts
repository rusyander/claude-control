import type { DelegationDecision } from '@agentdeck/contracts/core/capability';
import { describe, expect, it } from 'vitest';
import { createClaudeAdapter } from '../adapters/claude/claude.ts';
import { capabilitiesOf } from '../bootstrap/economy-wiring/capabilities.ts';
import { grantFilter } from './route-grants.ts';
import { decideTier } from './tier.ts';
import type { AllowedRoute, OverrideRow, TierInput, TierLadder } from './tier.types.ts';

/**
 * Закрепление CLI человеком (`adapter`, `mode:'pin'`) и суд ролей (этап 18, P195, ревью F-18/F-22):
 * закрепили CLI, а не локальную модель — роли ведущего остаются на D, тройка D с ограниченными
 * ролями по-прежнему делегат и берётся только вердиктом `delegate`, порядок набора ничего не решает.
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
const OWN: AllowedRoute = {
  adapter: 'claude',
  route: { kind: 'local', id: 'local:own' },
  modelPattern: 'qwen-coder',
  roles: ['mechanical'],
};
const OTHER: AllowedRoute = {
  adapter: 'codex',
  route: { kind: 'cli-login', id: 'cli-login:codex' },
  modelPattern: '*',
};
const PIN: OverrideRow = {
  seq: 1,
  scope: 'task',
  scopeId: TASK,
  field: 'adapter',
  value: 'claude',
  timing: 'now',
};
const DELEGATE: DelegationDecision = {
  verdict: 'delegate',
  difficulty: 'trivial',
  floor: 'light',
  reasons: ['trivial piece'],
  signals: {},
};
const input = (over: Partial<TierInput> = {}): TierInput => ({
  taskId: TASK,
  unitId: UNIT,
  stepId: STEP,
  stepModel: { tier: 'ceiling' },
  allowed: [OWN, D],
  ceiling: 'opus',
  overrides: [PIN],
  stepKind: 'review',
  role: 'review',
  defaultAdapter: 'claude',
  ladders: { claude: CLAUDE },
  capabilities: capabilitiesOf({ all: () => [createClaudeAdapter()] }),
  routeCapabilities: { 'local:own': { 'qwen-coder': 'frontier' } },
  ...over,
});
const orders: readonly [string, AllowedRoute[]][] = [
  ['own first', [OWN, D]],
  ['D first', [D, OWN]],
];

describe('adapter pin keeps the role court (F-18, F-22)', () => {
  describe.each(orders)('set order: %s', (_name, allowed) => {
    it.each(['review', 'plan'] as const)(
      'role %s stays on D, the restricted triple is held',
      (role) => {
        const got = decideTier(
          input({ allowed, role, stepKind: role === 'review' ? 'review' : 'plan' }),
        );
        expect(got.ok).toBe(true);
        if (!got.ok) return;
        expect(got.route.id).toBe('cli-login:claude');
        expect(got.delegation?.delegated ?? false).toBe(false);
      },
    );

    it('mechanical without a verdict stays on D and names the held delegate', () => {
      const got = decideTier(input({ allowed, role: 'mechanical', stepKind: 'implement' }));
      expect(got.ok).toBe(true);
      if (!got.ok) return;
      expect(got.route.id).toBe('cli-login:claude');
      expect(got.reasons.join('\n')).toMatch(
        /held: a delegate is taken only on a delegate verdict/,
      );
    });

    it('mechanical with a delegate verdict takes the delegate on the pinned CLI', () => {
      const got = decideTier(
        input({ allowed, role: 'mechanical', stepKind: 'implement', delegation: DELEGATE }),
      );
      expect(got.ok).toBe(true);
      if (!got.ok) return;
      expect(got.route.id).toBe('local:own');
      expect(got.delegation?.delegated).toBe(true);
    });
  });

  describe('F-118: a pin on a CLI whose triple is role-limited names the role limit first', () => {
    const QWEN = (roles?: AllowedRoute['roles']): AllowedRoute => ({
      adapter: 'qwen',
      route: { kind: 'cli-login', id: 'cli-login:qwen' },
      modelPattern: '*',
      ...(roles ? { roles } : {}),
    });
    const pinQwen: OverrideRow = { ...PIN, value: 'qwen' };
    const work = (roles: AllowedRoute['roles'], role: 'implement' | 'review', stepKind: string) =>
      decideTier(
        input({
          allowed: [D, QWEN(roles)],
          overrides: [pinQwen],
          role,
          stepKind: stepKind as TierInput['stepKind'],
        }),
      );

    it('implement on a qwen limited to cross-review: refused, the first reason is the role limit', () => {
      const got = work(['cross-review'], 'implement', 'implement');
      expect(got.ok).toBe(false);
      if (got.ok) return;
      expect(got.reasons[0]).toBe(
        'adapter qwen (override-task): its routes are not granted the role of this step; set-route with roles grants it',
      );
      expect(got.reasons.join('\n')).not.toContain('is not in the allowed set');
      // Настоящая причина по тройке названа тем же судом ролей.
      expect(got.reasons.join('\n')).toContain(
        'route qwen/cli-login:qwen/* not granted for implement: cross-review only (default provider qwen)',
      );
    });

    it('a pin on a CLI that is really absent from the set keeps its own reason', () => {
      const got = decideTier(input({ allowed: [D], overrides: [pinQwen], role: 'implement' }));
      expect(got.ok).toBe(false);
      if (got.ok) return;
      expect(got.reasons[0]).toBe('adapter qwen (override-task) is not in the allowed set');
    });

    it('control: a qwen without role limits is taken on the pin', () => {
      const got = work(undefined, 'implement', 'implement');
      expect(got.ok && got.adapter).toBe('qwen');
    });
  });

  it('a route of another adapter than the pin keeps the former filter result (not a delegate)', () => {
    const split = grantFilter(
      input({ allowed: [OWN, D, OTHER], role: 'mechanical', stepKind: 'implement' }),
      [OWN, D, OTHER],
      { taskId: TASK, unitId: UNIT, stepId: STEP },
      (r) => r.route.id,
    );
    expect(split.granted).toContain(OTHER);
    expect(split.granted).toContain(D);
    expect(split.delegates).toEqual([OWN]);
  });
});
