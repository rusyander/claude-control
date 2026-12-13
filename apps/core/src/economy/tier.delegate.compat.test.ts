import type { DelegationDecision } from '@agentdeck/contracts/core/capability';
import type { WindowDecision } from '@agentdeck/contracts/core/economy';
import { describe, expect, it } from 'vitest';
import { createClaudeAdapter } from '../adapters/claude/claude.ts';
import { capabilitiesOf } from '../bootstrap/economy-wiring/capabilities.ts';
import { delegateOptionsOf } from './tier-delegate.ts';
import { decideTier } from './tier.ts';
import type { AllowedRoute, TierInput, TierLadder } from './tier.types.ts';

/**
 * Делегат, которого судья `compat` не пустит (этап 18, P199/P230): своя модель просит CLI знать
 * окно (`limitsToTell`), а у Codex канала пределов нет — `window_untellable`. Суд `tier` не
 * предлагает такого делегата: кандидат снят до выбора, снятие названо
 * `delegate <label> skipped: compat refuses <code>`, шаг остаётся на D. Без делегирования карта
 * отказов ничего не меняет (P198).
 */

const TASK = '01920000-0000-7000-8000-0000000000a3';
const UNIT = '01920000-0000-7000-8000-0000000000b3';
const STEP = '01920000-0000-7000-8000-0000000000c3';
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
const CODEX_OWN: AllowedRoute = {
  adapter: 'codex',
  route: { kind: 'local', id: 'local:own' },
  modelPattern: 'qwen-coder',
  roles: ['mechanical'],
};
const CLAUDE_OWN: AllowedRoute = { ...CODEX_OWN, adapter: 'claude' };
const REFUSED = { 'codex@local:own': 'window_untellable' } as const;
const LINE = 'delegate codex/local:own/qwen-coder skipped: compat refuses window_untellable';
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
  allowed: [D, CODEX_OWN],
  ceiling: 'opus',
  overrides: [],
  stepKind: 'implement',
  role: 'mechanical',
  defaultAdapter: 'claude',
  ladders: { claude: CLAUDE },
  capabilities: capabilitiesOf({ all: () => [createClaudeAdapter()] }),
  routeCapabilities: { 'local:own': { 'qwen-coder': 'standard' } },
  delegation: verdict('delegate'),
  refusedBy: REFUSED,
  ...over,
});

describe('stage 18 P199/P230: a delegate compat refuses is never offered', () => {
  it('delegate verdict, the only delegate refused by compat: the step stays on D and the drop is named', () => {
    expect(delegateOptionsOf(input(), input().allowed)).toEqual([]);
    const got = decideTier(input());
    expect(got.ok).toBe(true);
    if (!got.ok) return;
    expect([got.adapter, got.route.id]).toEqual(['claude', 'cli-login:claude']);
    expect(got.delegation).toMatchObject({ verdict: 'delegate', delegated: false, route: null });
    expect(got.reasons).toContain(LINE);
  });

  it('a refused delegate beside a usable one: the usable one is taken, the refused one is named', () => {
    const got = decideTier(input({ allowed: [D, CODEX_OWN, CLAUDE_OWN] }));
    expect(got.ok && [got.adapter, got.route.id, got.model]).toEqual([
      'claude',
      'local:own',
      'qwen-coder',
    ]);
    expect(got.reasons).toContain(LINE);
  });

  it('keep verdict: nothing is delegated and the refused grant is still named', () => {
    const got = decideTier(input({ delegation: verdict('keep') }));
    expect(got.ok && got.route.id).toBe('cli-login:claude');
    expect(got.reasons).toContain(LINE);
  });

  it("D's window refused: a compat-refused delegate is no way out, the step waits for D", () => {
    const refused: WindowDecision = {
      routeId: 'cli-login:claude',
      limitKind: 'window',
      verdict: 'refused',
      defer: [],
      resumeAt: 1_000 + 7_200_000,
      reasons: ['five_hour refused'],
    };
    const got = decideTier(input({ windows: [refused] }));
    expect(got.ok).toBe(false);
    expect(got.reasons).toContain(LINE);
  });

  it('control: the same set without the refusal map delegates to the Codex grant', () => {
    const got = decideTier(input({ refusedBy: {} }));
    expect(got.ok && [got.adapter, got.route.id]).toEqual(['codex', 'local:own']);
    expect(got.reasons).not.toContain(LINE);
  });

  it('P198: delegation off ⇒ the refusal map changes nothing', () => {
    const off = { delegation: undefined, allowed: [D, CODEX_OWN, CLAUDE_OWN] };
    expect(decideTier(input({ ...off }))).toEqual(decideTier(input({ ...off, refusedBy: {} })));
    expect(decideTier(input({ ...off })).reasons).not.toContain(LINE);
  });
});
