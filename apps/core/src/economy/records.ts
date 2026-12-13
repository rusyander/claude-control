import type { DelegationDecision } from '@agentdeck/contracts/core/capability';
import type { JournalDataV1 } from '@agentdeck/contracts/core/journal';
import { numbersRecord } from './continuation.ts';
import type { ContinuationDecision } from './continuation.types.ts';
import { routeLabel } from './route-label.ts';
import type { TierDecision } from './tier.types.ts';

/**
 * Строки решений `tier` и `continuation` для журнала: числа судьи — в `numbers` (P14, «every
 * decision event carries numbers»), выход — то, по чему выученное потом узнаёт понижение и
 * правку человека (`applied`, `learning`). Id решения ставит пишущий.
 */

export type DecisionBody = Omit<JournalDataV1['decision'], 'decisionId'>;

export function tierDecisionBody(tier: TierDecision): DecisionBody {
  const output: DecisionBody['output'] = tier.ok
    ? {
        adapter: tier.adapter,
        route: routeLabel(tier.route),
        model: tier.model,
        effort: tier.effort,
        asked: tier.asked,
        applied: tier.applied,
        learning: tier.learning,
        warnings: tier.warnings,
        alternatives: tier.alternatives.map((a) => `${a.adapter}/${routeLabel(a.route)}`),
        skipped: tier.skipped.map((s) => `${routeLabel(s.route.route)}=${s.verdict}`),
        basis: tier.basis,
        // Этап 11: роль и откуда её ступень, эскалация (причина — `cause`: по `recordId` бриф
        // берёт отрывок провала), подъём по обучению и ключ, по которому копятся пробы.
        role: tier.role,
        roleSource: tier.roleSource,
        sources: { ...tier.sources },
        cause: tier.escalation ? { ...tier.escalation.cause } : null,
        atCeiling: tier.escalation?.atCeiling ?? false,
        promotion: tier.promotion
          ? { rungs: tier.promotion.rungs, evidence: [...tier.promotion.evidence] }
          : null,
        learnedKey: tier.learnedKey ? { ...tier.learnedKey } : null,
        // Этап 12 (P169): решение для начатой задачи — окно маршрут не двигало.
        started: tier.started === true,
        // P213/P214: пол плана и ступень ниже из-за длинного окна — только когда они есть.
        ...(tier.planFloor
          ? { planFloor: { ...tier.planFloor, from: { ...tier.planFloor.from } } }
          : {}),
        ...(tier.stepDown ? { stepDown: { ...tier.stepDown } } : {}),
        // Этап 18 (§3.12): делегирование — только у шага с вердиктом суда `delegate`.
        ...(tier.delegation
          ? {
              delegated: tier.delegation.delegated,
              capability: tier.delegation.capability,
              floor: tier.delegation.floor,
              top: { ...tier.delegation.top },
            }
          : {}),
        // Этап 18 (P225, ref B3): риск куска — ключ понижения выученного (`derive.ts` читает
        // `risk: {tier, workKind}`), и что понижение сделало — только у входа с риском.
        ...(tier.risk ? { risk: { ...tier.risk } } : {}),
        ...(tier.lowering ? { lowering: { ...tier.lowering } } : {}),
      }
    : {
        refused: true,
        alternatives: tier.alternatives.map((a) => `${a.adapter}/${routeLabel(a.route)}`),
        skipped: tier.skipped.map((s) => `${routeLabel(s.route.route)}=${s.verdict}`),
        basis: tier.basis,
        started: tier.started === true,
        // Отказ начатой задачи: какой маршрут шаг ждёт и что человек может выбрать кликом.
        ...(tier.waits
          ? { waits: `${tier.waits.route.adapter}/${routeLabel(tier.waits.route.route)}` }
          : {}),
        ...(tier.offers ? { offers: [...tier.offers] } : {}),
      };
  return {
    class: 'tier',
    inputs: [],
    facts: [],
    numbers: tier.numbers,
    reasons: tier.reasons,
    output,
  };
}

/**
 * Строка решения класса `delegate` (этап 18, §3.3, P200; журнал: `kind:'decision'`,
 * `class:'delegate'`) — до строки `tier`
 * шага и до его сессии: вердикт, трудность, пол, признаки и каждая причина.
 */
export function delegationDecisionBody(d: DelegationDecision): DecisionBody {
  const numbers: Record<string, number> = {};
  for (const [k, v] of Object.entries(d.signals))
    if (typeof v === 'number') numbers[k] = v;
    else if (typeof v === 'boolean') numbers[k] = v ? 1 : 0;
  return {
    class: 'delegate',
    inputs: [],
    facts: [],
    numbers,
    reasons: d.reasons,
    output: {
      verdict: d.verdict,
      difficulty: d.difficulty,
      floor: d.floor,
      signals: { ...d.signals },
    },
  };
}

export function continuationDecisionBody(c: ContinuationDecision): DecisionBody {
  return {
    class: 'continuation',
    inputs: [],
    facts: [],
    numbers: numbersRecord(c.numbers),
    reasons: c.reasons,
    output:
      c.mode === 'same-session'
        ? { mode: 'same-session', sessionId: c.sessionId, basis: c.basis }
        : {
            mode: 'fresh',
            reason: c.reason,
            forced: c.numbers.forced ?? null,
            basis: c.basis,
          },
  };
}
