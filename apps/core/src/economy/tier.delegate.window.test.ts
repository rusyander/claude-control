import type { DelegationDecision } from '@agentdeck/contracts/core/capability';
import type { WindowDecision } from '@agentdeck/contracts/core/economy';
import { describe, expect, it } from 'vitest';
import { createClaudeAdapter } from '../adapters/claude/claude.ts';
import { capabilitiesOf } from '../bootstrap/economy-wiring/capabilities.ts';
import { tierDecisionBody } from './records.ts';
import { decideTier } from './tier.ts';
import type { AllowedRoute, TierInput, TierLadder } from './tier.types.ts';

/**
 * P169 × делегирование (этап 18, §3.0 п. 6): делегирование — плановый выбор, а не вердикт окна.
 * Шаг, который суд `delegate` отдал делегату, идёт к нему под окном самого делегата, даже когда окно
 * D отказало: отказ D держит только верхний выбор. Шаг без вердикта `delegate` (или с `keep`) под
 * тем же отказом по-прежнему ждёт D и к делегату не уходит.
 */

const TASK = '01920000-0000-7000-8000-0000000000a2';
const UNIT = '01920000-0000-7000-8000-0000000000b2';
const STEP = '01920000-0000-7000-8000-0000000000c2';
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
const refusal = (routeId: string): WindowDecision => ({
  routeId,
  limitKind: 'window',
  verdict: 'refused',
  defer: [],
  resumeAt: 1_000 + 2 * 3_600_000,
  reasons: ['five_hour refused'],
});
const D_REFUSED = refusal('cli-login:claude');
const verdict = (v: 'delegate' | 'keep'): DelegationDecision => ({
  verdict: v,
  difficulty: v === 'delegate' ? 'trivial' : 'hard',
  floor: 'light',
  reasons: [],
  signals: {},
});
const input = (over: Partial<TierInput> = {}): TierInput => ({
  taskId: TASK,
  unitId: UNIT,
  stepId: STEP,
  stepModel: { tier: 'ceiling' },
  allowed: [D, OWN],
  ceiling: 'opus',
  overrides: [],
  stepKind: 'implement',
  role: 'mechanical',
  defaultAdapter: 'claude',
  ladders: { claude: CLAUDE },
  capabilities: capabilitiesOf({ all: () => [createClaudeAdapter()] }),
  routeCapabilities: { 'local:own': { 'qwen-coder': 'frontier' } },
  windows: [D_REFUSED],
  delegation: verdict('delegate'),
  ...over,
});
const STARTED_ON_D = {
  started: true,
  startedOn: { adapter: 'claude', route: { kind: 'cli-login', id: 'cli-login:claude' } },
} as const;
const WINDOW_LINE =
  "top pick route claude/cli-login:claude/* window refused: a delegated step runs on its delegate under the delegate's own window";

describe("stage 18 P169 × delegation: a delegated step runs under its delegate's window, not D's", () => {
  for (const [name, over] of [
    ['before any session (started:false)', { started: false }],
    ['a started task on D (startedOn)', STARTED_ON_D],
  ] as const) {
    it(`${name}: D refused, the delegated step runs on the delegate; the top pick and D's refusal are named`, () => {
      const got = decideTier(input(over));
      expect(got.ok).toBe(true);
      if (!got.ok) return;
      expect([got.adapter, got.route.id, got.model]).toEqual(['claude', 'local:own', 'qwen-coder']);
      expect(got.delegation).toMatchObject({
        verdict: 'delegate',
        delegated: true,
        route: 'claude/local:own/qwen-coder',
        top: { adapter: 'claude', route: 'cli-login:claude', model: 'opus' },
      });
      expect(got.skipped).toEqual([{ route: D, verdict: 'refused' }]);
      expect(got.numbers).toMatchObject({ delegated: 1, skipped: 1 });
      expect(got.reasons).toContain(WINDOW_LINE);
    });
  }

  it("the delegate's own window refused too: the step waits for D and names why the delegate was not taken", () => {
    const got = decideTier(input({ ...STARTED_ON_D, windows: [D_REFUSED, refusal('local:own')] }));
    expect(got.ok).toBe(false);
    if (got.ok) return;
    expect(got.waits?.route).toEqual(D);
    expect(got.reasons).toEqual(
      expect.arrayContaining([
        'delegate claude/local:own/qwen-coder skipped: window held — the step waits for the top pick',
        'delegate verdict waits for the top pick: no usable delegate',
      ]),
    );
  });

  it('F-318: a delegate skipped on the way is named in the reasons of the delegate that was taken', () => {
    const OTHER: AllowedRoute = {
      adapter: 'claude',
      route: { kind: 'local', id: 'local:other' },
      modelPattern: 'qwen-mini',
      roles: ['mechanical'],
    };
    const got = decideTier(
      input({
        ...STARTED_ON_D,
        allowed: [D, OWN, OTHER],
        windows: [D_REFUSED, refusal('local:own')],
        routeCapabilities: {
          'local:own': { 'qwen-coder': 'frontier' },
          'local:other': { 'qwen-mini': 'frontier' },
        },
      }),
    );
    expect(got.ok && got.route.id).toBe('local:other');
    expect(got.reasons).toContain(
      'delegate claude/local:own/qwen-coder skipped: window held — the step waits for the top pick',
    );
  });

  it('P169 holds for a step the judge did NOT delegate: keep verdict or no verdict, D refused ⇒ waits on D', () => {
    for (const delegation of [verdict('keep'), undefined]) {
      for (const over of [{ started: false }, STARTED_ON_D]) {
        const got = decideTier(input({ ...over, delegation }));
        expect(got.ok, `${delegation?.verdict ?? 'none'} started=${over.started}`).toBe(false);
        if (got.ok) continue;
        expect(got.reasons.some((r) => r.startsWith('delegated to'))).toBe(false);
      }
    }
  });

  describe("F-79: a delegated step carries nothing of D's top pick", () => {
    /** Долгое окно D на 99 %: верхний выбор опустился бы на ступень ниже (opus → sonnet). */
    const D_LONG: WindowDecision = {
      routeId: 'cli-login:claude',
      limitKind: 'window',
      verdict: 'held',
      defer: ['work', 'review', 'background'],
      resumeAt: null,
      reasons: ['seven_day ≥99%'],
      stepDown: true,
      window: 'seven_day',
    };

    it('the top pick stepped down by the window of D, the delegate did not: no stepDown, no D ranks, the row has none', () => {
      const keep = decideTier(input({ windows: [D_LONG], delegation: verdict('keep') }));
      expect(keep.ok && keep.stepDown).toMatchObject({ from: 'opus', to: 'sonnet' });
      const got = decideTier(input({ windows: [D_LONG] }));
      expect(got.ok).toBe(true);
      if (!got.ok) return;
      expect(got.delegation?.delegated).toBe(true);
      expect(got.route.id).toBe('local:own');
      expect(got.stepDown).toBeUndefined();
      expect(got.planFloor).toBeUndefined();
      // Модели делегата нет на лестнице Claude: ранги не про sonnet верхнего выбора D.
      expect(got.numbers).toMatchObject({ delegated: 1, modelRank: -1, effortRank: -1 });
      const body = tierDecisionBody(got);
      expect(body.output).not.toHaveProperty('stepDown');
      expect(body.output).not.toHaveProperty('planFloor');
      expect(body.numbers).toMatchObject({ modelRank: -1 });
      // Окно маршрута делегата не помечено «ступень ниже уже назначена».
      expect(got.skipped).toEqual([]);
    });

    it("a delegate whose model is on the delegate's own ladder carries the rank on that ladder", () => {
      const ON_LADDER: AllowedRoute = {
        adapter: 'claude',
        route: { kind: 'local', id: 'local:own' },
        modelPattern: 'haiku',
        roles: ['mechanical'],
      };
      const got = decideTier(
        input({
          allowed: [D, ON_LADDER],
          windows: [D_LONG],
          routeCapabilities: { 'local:own': { haiku: 'frontier' } },
        }),
      );
      expect(got.ok && got.route.id).toBe('local:own');
      expect(got.ok && got.model).toBe('haiku');
      expect(got.ok && got.numbers.modelRank).toBe(0);
      expect(got.ok && got.stepDown).toBeUndefined();
    });
  });

  it('control: D open ⇒ the delegated step reaches the delegate exactly as before (no window line)', () => {
    const got = decideTier(input({ windows: [] }));
    expect(got.ok && [got.route.id, got.skipped.length]).toEqual(['local:own', 0]);
    expect(got.reasons).not.toContain(WINDOW_LINE);
  });
});
