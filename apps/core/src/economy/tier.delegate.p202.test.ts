import { CAPABILITY_CLASSES, capabilityRank } from '@agentdeck/contracts/core/capability';
import type { Capability, DelegationDecision } from '@agentdeck/contracts/core/capability';
import { describe, expect, it } from 'vitest';
import { createClaudeAdapter } from '../adapters/claude/claude.ts';
import { capabilitiesOf } from '../bootstrap/economy-wiring/capabilities.ts';
import { canReview, meetsFloor } from './capability/index.ts';
import { decideTier } from './tier.ts';
import type { AllowedRoute, TierInput, TierLadder } from './tier.types.ts';

/**
 * P202 (этап 18, §3.2): класс способности `unknown` — не тихая «лёгкая» модель. Он не проходит
 * НИ ОДИН пол, значит, ничего не пишет; он не ревьюер никому, значит, ничего не проверяет; а
 * работу автора неизвестного класса проверяет любой известный. Код строже §3.2 («unknown» там
 * «лёгкий для письма»): безопасность держится в сторону отказа, замечание — в отчёте WP16.
 */

const ALL: readonly Capability[] = [...CAPABILITY_CLASSES, 'unknown'];

describe('stage 18 P202: the capability class «unknown» across the whole class matrix', () => {
  it('meetsFloor: every known class meets exactly the floors at or below it, unknown meets none', () => {
    for (const have of ALL)
      for (const floor of CAPABILITY_CLASSES) {
        const want = have !== 'unknown' && capabilityRank(have) >= capabilityRank(floor);
        expect(meetsFloor(have, floor), `${have} vs floor ${floor}`).toBe(want);
      }
    for (const floor of CAPABILITY_CLASSES) expect(meetsFloor('unknown', floor)).toBe(false);
  });

  it('canReview: an unknown reviewer reviews nobody, any known class reviews an unknown author, known pairs by rank', () => {
    for (const author of ALL) expect(canReview('unknown', author), `unknown→${author}`).toBe(false);
    for (const reviewer of CAPABILITY_CLASSES) expect(canReview(reviewer, 'unknown')).toBe(true);
    for (const reviewer of CAPABILITY_CLASSES)
      for (const author of CAPABILITY_CLASSES)
        expect(canReview(reviewer, author), `${reviewer}→${author}`).toBe(
          capabilityRank(reviewer) >= capabilityRank(author),
        );
  });
});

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
const OWN = (model: string): AllowedRoute => ({
  adapter: 'claude',
  route: { kind: 'local', id: 'local:own' },
  modelPattern: model,
  roles: ['mechanical'],
});
const verdict = (floor: DelegationDecision['floor']): DelegationDecision => ({
  verdict: 'delegate',
  difficulty: 'trivial',
  floor,
  reasons: [],
  signals: {},
});
const input = (over: Partial<TierInput> = {}): TierInput => ({
  taskId: TASK,
  unitId: UNIT,
  stepId: STEP,
  stepModel: { tier: 'ceiling' },
  allowed: [D, OWN('mystery')],
  ceiling: 'opus',
  overrides: [],
  stepKind: 'implement',
  role: 'mechanical',
  defaultAdapter: 'claude',
  ladders: { claude: CLAUDE },
  capabilities: capabilitiesOf({ all: () => [createClaudeAdapter()] }),
  routeCapabilities: { 'local:own': { known: 'light' } },
  ...over,
});

describe('stage 18 P202: a delegate of unknown class authors nothing, whatever the floor', () => {
  it.each(CAPABILITY_CLASSES)(
    'floor %s: the model without a class is skipped by name, D keeps the piece',
    (floor) => {
      const got = decideTier(input({ delegation: verdict(floor) }));
      expect(got.ok && got.route.id).toBe('cli-login:claude');
      expect(got.ok && got.delegation?.delegated).toBe(false);
      expect(got.reasons.join('\n')).toContain('delegate claude/local:own/mystery skipped');
    },
  );

  it('control: the same route with a declared class that meets the floor IS taken', () => {
    const got = decideTier(
      input({
        allowed: [D, OWN('known')],
        routeCapabilities: { 'local:own': { known: 'light' } },
        delegation: verdict('light'),
      }),
    );
    expect(got.ok && got.route.id).toBe('local:own');
    expect(got.ok && got.model).toBe('known');
  });
});
