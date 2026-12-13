import type { LearnedKey } from '@agentdeck/contracts/core/economy';
import type { LeadRole } from '@agentdeck/contracts/core/lead';
import { loweringArmOf } from './learned/lowering.ts';
import type { LoweringOutcome } from './learned/learned.types.ts';
import { effortRank, topEffort } from './tier-ladder.ts';
import { raiseCapabilityOf } from './tier-raise.ts';
import { capabilityOn } from './tier-delegate.ts';
import type { TierInput, TierLowering, TierPick } from './tier.types.ts';

/**
 * Понижение по риску куска (этап 18, ref B3/B4/B7, P225) — внутри суда `tier`, только когда вход
 * несёт риск единицы (`TierInput.risk`); без него путь прежний байт в байт (золотой корпус, база s13).
 *
 * Шаг понижается, только если ВСЁ: ступень риска ≤ R1, ключ понижения не заморожен растяжкой,
 * подъём по обучению ключа потолка — 0. И ОДНО из: механика с полным договором (`contract`), рука
 * пробы единицы (`probing`, корзина ниже доли пробы ступени), понижение по умолчанию
 * (`lowered-default`) вне удержания. Иначе — потолок с названной причиной.
 *
 * B7: реализация задачи класса S при R0/R1 на уровне `ceiling` — та же рука пробы (без договора):
 * так набираются пробы ступени ниже для работы, которую сценарий не помечал механикой.
 */

/** Ступень ниже и её ключ: что понижение взяло бы и под каким ключом потолка читаются пробы. */
export interface LowerTarget {
  key: LearnedKey | null;
  role: LeadRole | null;
  lower: string;
}

/**
 * Ключ фактов дороги (`TierInput.roadFacts`): пара переходник + маршрут. Набор задачи — тройки
 * переходник × маршрут × шаблон, один маршрут бывает у двух переходников, а версия CLI — своя у
 * каждого; ключ по одному id маршрута сверял бы выбор одного переходника с версией другого (F-60).
 */
export function roadKeyOf(adapter: string, routeId: string): string {
  return `${adapter}@${routeId}`;
}

/**
 * Версия CLI переходника, которую ядро ещё читает (загрузка, F-131, F-132): названа, но не
 * совпадёт ни с одной прочитанной, поэтому ключ понижения, заработанный на прочитанной версии,
 * идёт на испытание, а не понижает шаг без него. Не версия CLI и в счёт пробы не попадает.
 */
export const CLI_VERSION_UNREAD = 'unread';

/** Исход ключа понижения из выученного; нет порта или ключа — `null` (ключ не читается). */
function outcomeOf(
  input: TierInput,
  pick: TierPick,
  target: LowerTarget,
  promotionRungs: number,
): LoweringOutcome | null {
  const risk = input.risk;
  if (!risk || !input.learnedLowering || target.key === null) return null;
  const road = input.roadFacts?.[roadKeyOf(pick.route.adapter, pick.route.route.id)];
  return input.learnedLowering({
    key: target.key,
    workKind: risk.workKind,
    riskTier: risk.tier,
    class: input.taskClass ?? null,
    lowerTo: {
      model: target.lower,
      capability: capabilityOn(input, pick.route, target.lower),
    },
    ceilingHuman: input.ceiling !== null,
    promotionRungs,
    ...(road ? { current: road } : {}),
  });
}

/** Подъём по обучению ключа потолка (рука потолка — умолчание запроса, как у `applyPromotion`). */
function promotionOf(input: TierInput, key: LearnedKey | null, pick: TierPick): number {
  if (key === null || !input.learnedRaise) return 0;
  return (
    input.learnedRaise({ key, class: input.taskClass ?? null, ...raiseCapabilityOf(input, pick) })
      ?.rungs ?? 0
  );
}

function lower(pick: TierPick, to: string, reasons: string[], why: string): void {
  pick.model = to;
  pick.modelSource = 'tier';
  pick.applied = 'lowered';
  reasons.push(why);
}

/**
 * Решение понижения при известном риске. `contractPath` — механика уровня `lower-if-mechanical`
 * (договор может понизить); иначе (B7) понижает только рука выученного. Препятствия уровня
 * (правка человека, ревью, нет проверок, прошлый провал на ступени ниже) судит вызывающий.
 */
export function lowerByRisk(
  input: TierInput,
  pick: TierPick,
  target: LowerTarget,
  reasons: string[],
  contractPath: boolean,
): TierLowering {
  const risk = input.risk as NonNullable<TierInput['risk']>;
  const at = `risk ${risk.tier} ${risk.workKind}`;
  const base: TierLowering = { state: null, by: null, probe: false, holdout: false };
  const keep = (why: string, extra: Partial<TierLowering> = {}): TierLowering => {
    reasons.push(`tier lower kept at ceiling: ${at}: ${why}`);
    return { ...base, ...extra };
  };
  if (risk.tier === 'R2' || risk.tier === 'R3')
    return keep(
      risk.unknown
        ? 'own paths unknown, R2 for not knowing — never lowered'
        : 'never lowered, the ceiling holds',
    );
  const promotionRungs = promotionOf(input, target.key, pick);
  // Проба выключена (профиль «Максимум качества»): рука выученного не судится, рука — потолок. Но
  // заморозка растяжкой действует и там: на пути договора (механика) ключ спрашивается ради неё одной.
  const asked =
    risk.probe || (contractPath && target.role === 'mechanical' && risk.contract)
      ? outcomeOf(input, pick, target, promotionRungs)
      : null;
  const outcome = risk.probe || asked?.state === 'frozen' ? asked : null;
  const state = outcome?.state ?? null;
  if (state === 'frozen')
    return keep(`lowering key frozen by a tripwire (${outcome?.evidence.join(', ') ?? ''})`, {
      state,
    });
  if (promotionRungs > 0)
    return keep(`the ceiling key is promoted ${promotionRungs} rung(s)`, { state });
  if (contractPath && target.role === 'mechanical' && risk.contract) {
    lower(
      pick,
      target.lower,
      reasons,
      `model lowered to ${target.lower} (mechanical step, same checks): ${at}, the contract is complete`,
    );
    return { ...base, state, by: 'contract' };
  }
  if (!risk.probe) return keep('probing is off for this profile', { state });
  if (!outcome) return keep('no learned lowering key to probe');
  const arm = loweringArmOf(outcome, input.taskId, input.unitId ?? input.stepId ?? '');
  const why = outcome.why.at(-1) ?? outcome.state;
  if (arm.arm === 'lowered') {
    const by = outcome.state === 'lowered-default' ? 'lowered-default' : 'probe';
    lower(
      pick,
      target.lower,
      reasons,
      `model lowered to ${target.lower} (${by === 'probe' ? `probe arm, bucket ${arm.bucket}` : 'lowered by default'}): ${at}; ${why}`,
    );
    return { state, by, probe: arm.probe, holdout: false };
  }
  if (arm.holdout)
    return keep(`unit held at the ceiling (holdout bucket ${arm.bucket}); ${why}`, {
      state,
      holdout: true,
    });
  if (outcome.state === 'probing')
    return keep(`unit outside the probe share (bucket ${arm.bucket}); ${why}`, { state });
  return keep(why, { state });
}

/**
 * B4: ревью куска R3 — усилие ревьюера до верха лестницы (никогда `max`), если его не назвал
 * человек. Ставится после пола ревьюера: ревьюер и так не ниже автора, R3 поднимает дальше.
 */
export function raiseR3Reviewer(input: TierInput, pick: TierPick, reasons: string[]): void {
  if (input.risk?.tier !== 'R3' || input.stepKind !== 'review' || pick.effortHuman) return;
  const ladder = input.ladders?.[pick.route.adapter];
  const top = topEffort(ladder);
  if (top === null) {
    reasons.push('risk R3 review: no effort ladder to raise the reviewer on');
    return;
  }
  if ((effortRank(ladder, pick.effort) ?? -1) >= (effortRank(ladder, top) as number)) return;
  pick.effort = top;
  pick.effortSource = 'tier';
  reasons.push(`risk R3 review: reviewer effort raised to ${top}`);
}
