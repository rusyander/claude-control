import type { DelegationDecision } from '@agentdeck/contracts/core/capability';
import type { RefusalCode } from '@agentdeck/contracts/core/routes';
import type { CliAdapter } from '../../../adapters/adapter.types.ts';
import { createClaudeAdapter } from '../../../adapters/claude/claude.ts';
import { capabilitiesOf } from '../../../bootstrap/economy-wiring/capabilities.ts';
import { delegateRefusalsOf } from '../../../bootstrap/economy-wiring/route-capabilities.ts';
import { decideDelegation } from '../../../economy/delegate/index.ts';
import type { DelegationInput } from '../../../economy/delegate/delegate.types.ts';
import {
  capabilityOn,
  delegateCandidates,
  delegateOptionsOf,
} from '../../../economy/tier-delegate.ts';
import { decideTier } from '../../../economy/tier.ts';
import type { AllowedRoute, TierDecision, TierInput } from '../../../economy/tier.types.ts';
import { OWN_CAPS } from '../../../routes/local/own/route/types.ts';
import { DELEGATE_MODEL, LADDERS } from './delegation-stand.ts';

/**
 * Делегат чужого CLI на своей модели перед судами `delegate` и `tier` (этап 18, P199/P230) — тем
 * путём, которым их кормит сборка: карта отказов `delegateRefusalsOf` над настоящими переходниками
 * и настоящими возможностями своей модели (`OWN_CAPS`), затем делегаты шага (`delegateOptionsOf`),
 * вердикт `delegate` и решение `tier` с этим вердиктом. Контроль — тот же вход без карты.
 */

const TASK = '01920000-0000-7000-8000-0000000000a4';
const UNIT = '01920000-0000-7000-8000-0000000000b4';
const STEP = '01920000-0000-7000-8000-0000000000c4';
export const OWN_ID = 'local:own';
export const LOGIN_ID = 'cli-login:claude';

const D: AllowedRoute = {
  adapter: 'claude',
  route: { kind: 'cli-login', id: LOGIN_ID },
  modelPattern: '*',
};

const FACTS: Omit<DelegationInput, 'delegates' | 'top'> = {
  enabled: true,
  implement: false,
  forcedOff: null,
  role: 'mechanical',
  stepKind: 'implement',
  contractComplete: true,
  ownedPaths: ['src/a.ts'],
  taskClass: 'S',
  risk: { tier: 'R1', unknown: false, reasons: ['code-mechanical inside its owned paths: R1'] },
  checkCovered: true,
  coverageWhy: 'contract check unit-tests reaches every owned path',
  midChecks: 'unit',
  priorFailure: null,
  delegatedBefore: false,
  humanPin: null,
  expectedSaving: null,
};

export interface CompatDelegation {
  refusedBy: Record<string, RefusalCode>;
  verdict: DelegationDecision;
  tier: TierDecision;
  /** Тот же вход без карты отказов: вердикт и решение до этапа 18 P199/P230. */
  control: { verdict: DelegationDecision; tier: TierDecision };
}

/**
 * Класс верхнего выбора D — тем путём, что и сборка (`route-step.ts` `delegationOf`): пробный суд
 * без делегата, при отказе окна — суд без окон, затем возможность выбранной тройки на её модели.
 */
function topOf(input: TierInput): DelegationInput['top'] {
  const probe = decideTier(input);
  const planned = probe.ok ? probe : decideTier({ ...input, windows: [] });
  return planned.ok
    ? capabilityOn(
        input,
        { adapter: planned.adapter, route: planned.route, modelPattern: planned.modelPattern },
        planned.model,
      )
    : 'unknown';
}

function judged(input: TierInput): { verdict: DelegationDecision; tier: TierDecision } {
  const options = delegateOptionsOf(input, input.allowed);
  const verdict = decideDelegation({
    ...FACTS,
    delegates: delegateCandidates(options),
    top: topOf(input),
  });
  return { verdict, tier: decideTier({ ...input, delegation: verdict }) };
}

/** Делегат `delegate` на `local:own/<DELEGATE_MODEL>` (класс `standard`) рядом с D — Claude по входу. */
export function compatDelegation(delegate: CliAdapter): CompatDelegation {
  const claude = createClaudeAdapter();
  const refusedBy = delegateRefusalsOf([claude, delegate], [{ id: OWN_ID, caps: OWN_CAPS }]);
  const input: TierInput = {
    taskId: TASK,
    unitId: UNIT,
    stepId: STEP,
    stepModel: { tier: 'ceiling' },
    allowed: [
      D,
      {
        adapter: delegate.id,
        route: { kind: 'local', id: OWN_ID },
        modelPattern: DELEGATE_MODEL,
        roles: ['mechanical'],
      },
    ],
    ceiling: 'opus',
    overrides: [],
    stepKind: 'implement',
    role: 'mechanical',
    defaultAdapter: 'claude',
    ladders: LADDERS,
    capabilities: capabilitiesOf({ all: () => [claude, delegate] }),
    routeCapabilities: { [OWN_ID]: { [DELEGATE_MODEL]: 'standard' } },
  };
  return { refusedBy, ...judged({ ...input, refusedBy }), control: judged(input) };
}
