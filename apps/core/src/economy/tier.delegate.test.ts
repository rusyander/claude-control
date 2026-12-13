import type { DelegationDecision } from '@agentdeck/contracts/core/capability';
import type { WindowDecision } from '@agentdeck/contracts/core/economy';
import { describe, expect, it } from 'vitest';
import { createClaudeAdapter } from '../adapters/claude/claude.ts';
import { capabilitiesOf } from '../bootstrap/economy-wiring/capabilities.ts';
import { decideTier } from './tier.ts';
import type { AllowedRoute, TierInput, TierLadder } from './tier.types.ts';

/**
 * Делегат внутри суда `tier` (этап 18, §3.4–3.6, P195, P196): тройка с ограниченными ролями
 * берётся только вердиктом `delegate`; окно делегата не ждут (S5); класс не ниже пола; среди
 * годных — самый слабый; ревьюер работы делегата не ниже его класса (L5).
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
const OWN = (model: string, roles: AllowedRoute['roles'] = ['mechanical']): AllowedRoute => ({
  adapter: 'claude',
  route: { kind: 'local', id: 'local:own' },
  modelPattern: model,
  roles,
});

const verdict = (over: Partial<DelegationDecision> = {}): DelegationDecision => ({
  verdict: 'delegate',
  difficulty: 'trivial',
  floor: 'light',
  reasons: [],
  signals: {},
  ...over,
});

const input = (over: Partial<TierInput> = {}): TierInput => ({
  taskId: TASK,
  unitId: UNIT,
  stepId: STEP,
  stepModel: { tier: 'ceiling' },
  allowed: [D, OWN('qwen-coder')],
  ceiling: 'opus',
  overrides: [],
  stepKind: 'implement',
  role: 'mechanical',
  defaultAdapter: 'claude',
  ladders: { claude: CLAUDE },
  capabilities: capabilitiesOf({ all: () => [createClaudeAdapter()] }),
  routeCapabilities: { 'local:own': { 'qwen-coder': 'standard', 'qwen-mini': 'light' } },
  ...over,
});

const refused = (routeId: string): WindowDecision => ({
  routeId,
  limitKind: 'window',
  verdict: 'refused',
  defer: [],
  resumeAt: null,
  reasons: [],
});

describe('stage 18: delegate pick inside tier (economy/tier-delegate)', () => {
  it('without a delegate verdict the role-limited triple is held and D runs', () => {
    const got = decideTier(input());
    expect(got.ok && got.route.id).toBe('cli-login:claude');
    expect(got.reasons).toContain(
      'route claude/local:own/qwen-coder held: a delegate is taken only on a delegate verdict',
    );
    expect(got.ok && got.delegation).toBeUndefined();
  });

  it('a keep verdict stays on the top pick and records delegated:false', () => {
    const got = decideTier(input({ delegation: verdict({ verdict: 'keep' }) }));
    expect(got.ok).toBe(true);
    if (!got.ok) return;
    expect(got.route.id).toBe('cli-login:claude');
    expect(got.delegation).toMatchObject({ verdict: 'keep', delegated: false, route: null });
  });

  it('a delegate verdict takes the delegate: own model, no effort, delegate sources', () => {
    const got = decideTier(input({ delegation: verdict() }));
    expect(got.ok).toBe(true);
    if (!got.ok) return;
    expect(got.route.id).toBe('local:own');
    expect(got.model).toBe('qwen-coder');
    expect(got.effort).toBeNull();
    expect(got.sources).toEqual({ adapter: 'delegate', model: 'delegate', effort: 'delegate' });
    expect(got.numbers.delegated).toBe(1);
    expect(got.numbers.offline).toBe(1);
    expect(got.delegation).toMatchObject({
      delegated: true,
      capability: 'standard',
      top: { adapter: 'claude', route: 'cli-login:claude', model: 'opus' },
    });
  });

  it('a held delegate window falls back to the top pick, no wait (S5)', () => {
    const got = decideTier(input({ delegation: verdict(), windows: [refused('local:own')] }));
    expect(got.ok && got.route.id).toBe('cli-login:claude');
    expect(got.reasons).toContain(
      'delegate claude/local:own/qwen-coder skipped: window held — the top pick runs, no wait',
    );
    expect(got.ok && got.delegation?.delegated).toBe(false);
  });

  it('a delegate below the floor is skipped by name', () => {
    const got = decideTier(input({ delegation: verdict({ floor: 'strong' }) }));
    expect(got.ok && got.route.id).toBe('cli-login:claude');
    expect(got.reasons).toContain(
      'delegate claude/local:own/qwen-coder skipped: capability standard below floor strong',
    );
  });

  it('a pattern naming no served model is skipped, never sent with the D rung name', () => {
    const got = decideTier(input({ allowed: [D, OWN('qwen*')], delegation: verdict() }));
    expect(got.ok && got.route.id).toBe('cli-login:claude');
    expect(got.reasons).toContain(
      'delegate claude/local:own/qwen* skipped: no model named under qwen*',
    );
    const served = decideTier(
      input({
        allowed: [D, OWN('qwen*')],
        delegation: verdict(),
        servedModels: () => ['llama', 'qwen-mini'],
      }),
    );
    expect(served.ok && served.model).toBe('qwen-mini');
  });

  it('among usable delegates the weakest class the floor admits wins', () => {
    const got = decideTier(
      input({ allowed: [D, OWN('qwen-coder'), OWN('qwen-mini')], delegation: verdict() }),
    );
    expect(got.ok && got.model).toBe('qwen-mini');
  });

  it('a triple limited to mechanical is never a delegate of an implement step', () => {
    const got = decideTier(input({ role: 'implement', delegation: verdict() }));
    expect(got.ok && got.route.id).toBe('cli-login:claude');
  });
});

describe('stage 18 review: delegate pick edges (F-61, F-317, F-320)', () => {
  it('F-61: a `*` pattern on a route with an address and no served model is skipped, not sent as the CLI model', () => {
    const got = decideTier(input({ allowed: [D, OWN('*')], delegation: verdict() }));
    expect(got.ok && got.route.id).toBe('cli-login:claude');
    expect(got.reasons).toContain('delegate claude/local:own/* skipped: no model named under *');
    expect(got.ok && got.delegation?.delegated).toBe(false);
  });

  describe('F-319, F-320: «the CLI default model» follows the binding of the registry route, as the lease does', () => {
    /** Реестр с привязкой: `via` решает, годится ли модель по умолчанию CLI (`modelRequired`). */
    const registryOf = (routes: { id: string; kind: string; via: 'cli-login' | 'endpoint' }[]) => {
      const row = (r: (typeof routes)[number]) => ({
        id: r.id,
        kind: r.kind,
        caps: {
          dialects: ['anthropic-messages'],
          offline: true,
          sessionCap: null,
          binding:
            r.via === 'cli-login' ? { via: 'cli-login', adapter: 'claude' } : { via: 'endpoint' },
        },
      });
      return {
        ofKind: (kind: string) => routes.filter((r) => r.kind === kind).map(row),
        require: (id: string) => row(routes.find((r) => r.id === id)!),
      } as unknown as TierInput['registry'];
    };
    const withRegistry = (via: 'cli-login' | 'endpoint', kind: 'local' | 'cli-login') => {
      const own: AllowedRoute = { ...OWN('*'), route: { kind, id: 'local:own' } };
      return decideTier(
        input({
          allowed: [D, own],
          delegation: verdict(),
          machineCapabilities: [{ adapter: 'claude', model: '*', capability: 'standard' }],
          registry: registryOf([
            { id: 'cli-login:claude', kind: 'cli-login', via: 'cli-login' },
            { id: 'local:own', kind, via },
          ]),
        }),
      );
    };

    it('a route of another kind whose binding is the CLI login takes the CLI default model', () => {
      const got = withRegistry('cli-login', 'local');
      expect(got.ok && got.route.id).toBe('local:own');
      expect(got.ok && got.model).toBeNull();
    });

    it('a cli-login kind whose binding is an endpoint needs a named model and is skipped', () => {
      const got = withRegistry('endpoint', 'cli-login');
      expect(got.ok && got.route.id).toBe('cli-login:claude');
      expect(got.reasons).toContain(
        'delegate claude/cli-login:local:own/* skipped: no model named under *',
      );
    });
  });

  it('F-317: a busy local slot skips the delegate by name, the top pick runs', () => {
    const got = decideTier(input({ delegation: verdict(), busySlots: ['local:own'] }));
    expect(got.ok && got.route.id).toBe('cli-login:claude');
    expect(got.reasons).toContain(
      'delegate claude/local:own/qwen-coder skipped: local slot busy — the top pick runs, no wait',
    );
  });

  it('F-320: a delegate on a long window (step-down hold) is skipped by name, never waited for; the top pick runs', () => {
    const long: WindowDecision = {
      routeId: 'local:own',
      limitKind: 'window',
      verdict: 'held',
      defer: ['work', 'review', 'background'],
      resumeAt: null,
      reasons: ['seven_day ≥99%'],
      stepDown: true,
      window: 'seven_day',
    };
    const got = decideTier(input({ delegation: verdict(), windows: [long] }));
    expect(got.ok && got.route.id).toBe('cli-login:claude');
    expect(got.reasons).toContain(
      'delegate claude/local:own/qwen-coder skipped: window held — the top pick runs, no wait',
    );
    expect(got.ok && got.delegation?.delegated).toBe(false);
    // Без окна тот же вход берёт делегата: красное выше — от окна, не от входа.
    expect(decideTier(input({ delegation: verdict() })).ok).toBe(true);
    const free = decideTier(input({ delegation: verdict() }));
    expect(free.ok && free.route.id).toBe('local:own');
  });

  it('F-317: a paid key is no delegate unless the paid fallback is on', () => {
    const KEY: AllowedRoute = {
      adapter: 'claude',
      route: { kind: 'api-key', id: 'api-key:claude' },
      modelPattern: 'haiku',
      roles: ['mechanical'],
    };
    const got = decideTier(input({ allowed: [D, KEY], delegation: verdict() }));
    expect(got.ok && got.route.id).toBe('cli-login:claude');
    expect(got.reasons).toContain(
      'delegate claude/api-key:claude/haiku skipped: a paid key is never a saving',
    );
    // F-320: the same key IS taken once the paid fallback is on — the skip above is the flag, not the key.
    const paid = decideTier(
      input({ allowed: [D, KEY], delegation: verdict(), paidOnRefusal: true }),
    );
    expect(paid.ok && paid.route.id).toBe('api-key:claude');
  });
});

describe('stage 18: reviewer of delegated work (L5, P196)', () => {
  const review = (over: Partial<TierInput>): TierInput =>
    input({ stepKind: 'review', role: 'review', allowed: [D], ...over });

  it('a reviewer below the delegate class is raised on its own ladder by capability', () => {
    const got = decideTier(
      review({
        ceiling: 'haiku',
        routeCapabilities: { 'local:own': { big: 'strong' } },
        author: {
          adapter: 'claude',
          model: 'big',
          effort: null,
          route: { kind: 'local', id: 'local:own' },
          delegated: true,
        },
      }),
    );
    expect(got.ok).toBe(true);
    if (!got.ok) return;
    expect(got.model).toBe('sonnet');
    expect(got.reasons).toContainEqual(
      expect.stringMatching(
        /^reviewer of delegated work: capability standard vs author strong .*; reviewer raised haiku → sonnet$/,
      ),
    );
  });

  it('no rung reaches the author class: the step is refused with the reason', () => {
    const got = decideTier(
      review({
        allowed: [{ ...D, modelPattern: 'haiku' }],
        routeCapabilities: { 'local:own': { big: 'frontier' } },
        author: {
          adapter: 'claude',
          model: 'big',
          effort: null,
          route: { kind: 'local', id: 'local:own' },
          delegated: true,
        },
      }),
    );
    expect(got.ok).toBe(false);
    if (got.ok) return;
    expect(got.reasons.join('\n')).toContain(
      "reviewer cannot reach the delegated author's capability frontier",
    );
  });

  it('a human-chosen reviewer below the delegate wins with one warning', () => {
    const got = decideTier(
      review({
        roleRow: { row: { tier: 'ceiling', model: 'haiku' }, source: 'profile' },
        routeCapabilities: { 'local:own': { big: 'strong' } },
        author: {
          adapter: 'claude',
          model: 'big',
          effort: null,
          route: { kind: 'local', id: 'local:own' },
          delegated: true,
        },
      }),
    );
    expect(got.ok).toBe(true);
    if (!got.ok) return;
    expect(got.model).toBe('haiku');
    expect(got.warnings).toContain(
      'reviewer below the delegated author by user override: standard < strong',
    );
  });

  it('an author of unknown class passes any reviewer and the decision names it', () => {
    const got = decideTier(
      review({
        author: {
          adapter: 'claude',
          model: 'mystery',
          effort: null,
          route: { kind: 'local', id: 'local:own' },
          delegated: true,
        },
      }),
    );
    expect(got.ok).toBe(true);
    expect(got.reasons).toContainEqual(
      expect.stringMatching(/^reviewer of delegated work: capability frontier vs author unknown/),
    );
  });
});
