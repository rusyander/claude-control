import type { LeadRole, Promotion } from '@agentdeck/contracts/core/lead';
import { PROMOTION_DEFAULT } from '@agentdeck/contracts/core/lead';
import { difficultyOf, savingOf } from '../../economy/delegate/index.ts';
import {
  delegateDemotionOf,
  keyOf,
  kindKeyOf,
  type LearnedTable,
} from '../../economy/learned/index.ts';
import { offlineOf, type DelegateOption } from '../../economy/tier-delegate.ts';
import type { TierDecision, TierInput } from '../../economy/tier.types.ts';

/**
 * Ожидаемая экономия куска для суда `delegate` (этап 18, §3.3/§3.7, P225) — то же правило, что у
 * счёта экономии после задачи (`savingOf`, `economy/delegate/ledger.ts`), но наперёд, по выученному:
 * - верх D — p90 токенов бюджета ключа верхнего выбора (`byKey`, иначе вид шага проекта `byKind`;
 *   медианы токенов таблица не держит — p90 и есть её оценка шага, та же, что у бюджета);
 * - расход делегата — ноль только у офлайн-маршрута (окна там нет); у делегата с окном расход
 *   наперёд не известен, и такой делегат экономии не даёт оценки;
 * - повтор — доля провалов первого прохода делегата (`delegateDemotionOf`: свои пробы маршрута или
 *   совокупность его класса) × верх D; проб не хватило — оценки нет;
 * - лишнее ревью наперёд не оценивается (ноль): счёт после задачи его покажет.
 * Лучшая оценка среди годных делегатов; ни одной — `null` (суд `delegate` не судит экономию).
 */

type TierOk = Extract<TierDecision, { ok: true }>;

export function expectedSavingOf(
  table: LearnedTable | null,
  input: TierInput,
  top: TierOk,
  options: readonly DelegateOption[],
  role: LeadRole,
  /** Окно выученного делегатов (`delegation.promotion`); нет — `PROMOTION_DEFAULT`, как у разжалования. */
  promotion: Promotion = PROMOTION_DEFAULT,
  /**
   * Трудность куска (`difficultyOf`): та же, что у разжалования (`route-demotion.ts`) — иначе
   * априор класса брался бы по пробам любой трудности и снимал делегата, которого разжалование
   * не судило (F-52). Нет — по любой, как раньше.
   */
  difficulty?: ReturnType<typeof difficultyOf>,
): number | null {
  const key = top.learnedKey;
  if (table === null || key === null) return null;
  const stats = table.byKey[keyOf(key)] ?? table.byKind[kindKeyOf(key)];
  if (!stats || stats.runs === 0) return null;
  const topEstimate = stats.p90Tokens;
  let best: number | null = null;
  for (const o of options) {
    if (o.unnamed || !offlineOf(input, o.route)) continue;
    const demotion = delegateDemotionOf(
      table,
      {
        project: key.project,
        role,
        adapter: o.route.adapter,
        route: o.route.route.id,
        model: o.model,
        ...(o.capability !== 'unknown' ? { capability: o.capability } : {}),
        ...(difficulty ? { difficulty } : {}),
      },
      promotion,
    );
    // Проб меньше порога подъёма — доля провалов не судится (как у разжалования): оценки нет.
    if (demotion.basis === null || demotion.rate === null) continue;
    const saving = savingOf({
      unitId: input.unitId ?? '',
      route: `${o.route.adapter}/${o.route.route.id}/${o.model ?? 'cli default'}`,
      topEstimate,
      delegateCost: 0,
      redoCost: Math.round((1 - demotion.rate) * topEstimate),
      reviewCost: 0,
      returned: false,
    });
    if (best === null || saving > best) best = saving;
  }
  return best;
}
