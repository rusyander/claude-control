import type { DelegationDecision } from '@agentdeck/contracts/core/capability';
import type { WindowDecision } from '@agentdeck/contracts/core/economy';
import { describe, expect, it } from 'vitest';
import { createClaudeAdapter } from '../adapters/claude/claude.ts';
import { capabilitiesOf } from '../bootstrap/economy-wiring/capabilities.ts';
import { decideTier } from './tier.ts';
import type { AllowedRoute, TierInput, TierLadder } from './tier.types.ts';

/**
 * P169 под делегированием (этап 18, §3.10, G7): окно, отказавшее D посреди задачи, не уводит
 * шаг, оставленный на D, к делегату. Сессии делегата плановый маршрут D не двигают (`started:
 * false` — «выбор как на запуске»), а держит делегата от шага ведущего не это, а раскладка по
 * ролям (`grantFilter`: тройка с ролью «механика» — делегат, не годный маршрут для роли
 * ведущего). Здесь — суд `tier` на каждой комбинации «начата / не начата» × «окно D».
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
const FIVE: WindowDecision = {
  routeId: 'cli-login:claude',
  limitKind: 'window',
  verdict: 'refused',
  defer: [],
  resumeAt: 1_000 + 2 * 3_600_000,
  reasons: ['five_hour refused'],
};
const DELEGATE: DelegationDecision = {
  verdict: 'delegate',
  difficulty: 'trivial',
  floor: 'light',
  reasons: [],
  signals: {},
};
const input = (over: Partial<TierInput> = {}): TierInput => ({
  taskId: TASK,
  unitId: UNIT,
  stepId: STEP,
  stepModel: { tier: 'ceiling' },
  allowed: [D, OWN],
  ceiling: 'opus',
  overrides: [],
  stepKind: 'review',
  role: 'review',
  defaultAdapter: 'claude',
  ladders: { claude: CLAUDE },
  capabilities: capabilitiesOf({ all: () => [createClaudeAdapter()] }),
  routeCapabilities: { 'local:own': { 'qwen-coder': 'frontier' } },
  windows: [FIVE],
  ...over,
});

describe('stage 18 P169 × G7: a window refusing D never hands a lead step to the delegate', () => {
  it('only delegated sessions so far (started:false): the lead step is not moved to the delegate, the window holds it', () => {
    const got = decideTier(input({ started: false }));
    expect(got.ok).toBe(false);
    if (got.ok) return;
    expect(got.reasons).toContain(
      'route claude/local:own/qwen-coder not granted for a lead role: mechanical only (default provider claude)',
    );
    expect(got.offers ?? []).not.toContain('local:own');
  });

  it('every lead role under the same refusal holds instead of reaching the delegate, a forged verdict included', () => {
    for (const role of ['intake', 'recon', 'plan', 'review', 'integrate'] as const) {
      for (const delegation of [undefined, DELEGATE]) {
        const got = decideTier(
          input({
            role,
            stepKind: role,
            started: false,
            ...(delegation ? { delegation } : {}),
          }),
        );
        expect(got.ok, `${role} ${delegation ? 'forged' : 'plain'}`).toBe(false);
      }
    }
  });

  it('a started task on D (startedOn): the refusal holds the step on D, the delegate is not taken either', () => {
    const got = decideTier(
      input({
        started: true,
        startedOn: { adapter: 'claude', route: { kind: 'cli-login', id: 'cli-login:claude' } },
      }),
    );
    expect(got.ok).toBe(false);
    if (got.ok) return;
    expect(got.reasons).toContain(
      'route claude/local:own/qwen-coder not granted for a lead role: mechanical only (default provider claude)',
    );
  });

  it('control: with the window open the same lead step runs on D, not the delegate', () => {
    const got = decideTier(input({ windows: [], started: false }));
    expect(got.ok && got.route.id).toBe('cli-login:claude');
  });

  it('control: a MECHANICAL step with a delegate verdict reaches the delegate with D open; with D refused it never runs on D', () => {
    const mech = {
      role: 'mechanical',
      stepKind: 'implement',
      started: false,
      delegation: DELEGATE,
    } as const;
    const open = decideTier(input({ ...mech, windows: [] }));
    expect(open.ok && open.route.id).toBe('local:own');
    const refused = decideTier(input(mech));
    expect(refused.ok && refused.route.id !== 'local:own' ? refused.route.id : null).toBeNull();
  });
});
