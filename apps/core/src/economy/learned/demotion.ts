import type { FirstPassSample } from '@agentdeck/contracts/core/economy';
import type { Promotion } from '@agentdeck/contracts/core/lead';
import { roleOfKey } from './derive.ts';
import type { DemotionOutcome, DemotionQuery, LearnedTable } from './learned.types.ts';
import { capabilityPriorOf } from './prior.ts';

/**
 * Разжалование делегата (этап 18, §3.7): маршрут, чей первый проход для (проект, роль) в последнем
 * окне ниже порога при не меньше `minSamples` проб, разжалован для этой пары — с названной причиной
 * («qwen3.x-27b on local/own: first pass 9/20 for mechanical in r1, below 0.85»). Числа — окна
 * подъёма (`PROMOTION_DEFAULT`, или `delegation.promotion`, если дано). Пробы маршрута — его руки
 * потолка и делегата (пониженная проба лежит под ключом потолка D и меряет другую модель). Холодный
 * маршрут с названным классом судится по совокупности класса (P201, `basis: 'capability'`).
 * Чистая функция: что делать с разжалованным, решает суд `delegate`.
 */

/**
 * Кольцо собственного маршрута — все трудности вместе: маршрут судится целиком, а не по трудности
 * куска (трудность — довод только совокупности класса холодного маршрута, `prior.ts`).
 */
function ringOf(table: LearnedTable, q: DemotionQuery): FirstPassSample[] {
  const out: FirstPassSample[] = [];
  for (const [id, samples] of Object.entries(table.firstPass ?? {})) {
    const key = table.firstPassKeys?.[id];
    if (
      !key ||
      key.project !== q.project ||
      roleOfKey(key) !== q.role ||
      key.adapter !== q.adapter ||
      key.route !== q.route ||
      (key.model ?? null) !== q.model
    )
      continue;
    for (const s of samples) if (s.arm !== 'lowered') out.push(s);
  }
  return out.sort((a, b) => a.at - b.at);
}

export function delegateDemotionOf(
  table: LearnedTable,
  q: DemotionQuery,
  promotion: Promotion,
): DemotionOutcome {
  const own = ringOf(table, q);
  const prior =
    own.length < promotion.minSamples && q.capability
      ? capabilityPriorOf(table, {
          project: q.project,
          role: q.role,
          capability: q.capability,
          ...(q.difficulty ? { difficulty: q.difficulty } : {}),
        })
      : [];
  const basis =
    own.length >= promotion.minSamples
      ? 'route'
      : prior.length >= promotion.minSamples
        ? 'capability'
        : null;
  const at = `${q.model ?? 'cli default'} on ${q.adapter}/${q.route}`;
  const ring = (basis === 'capability' ? prior : own).slice(-promotion.window);
  const passed = ring.filter((s) => s.passed).length;
  if (basis === null)
    return {
      demoted: false,
      rate: ring.length === 0 ? null : passed / ring.length,
      passed,
      samples: ring.length,
      basis,
      why: `${at}: ${ring.length} first-pass samples for ${q.role} in ${q.project}, fewer than ${promotion.minSamples}: not judged`,
    };
  const rate = passed / ring.length;
  const demoted = rate < promotion.threshold;
  const via = basis === 'capability' ? ` (${q.capability} capability prior)` : '';
  return {
    demoted,
    rate,
    passed,
    samples: ring.length,
    basis,
    why: `${at}: first pass ${passed}/${ring.length}${via} for ${q.role} in ${q.project}, ${demoted ? 'below' : 'at or above'} ${promotion.threshold}`,
  };
}
