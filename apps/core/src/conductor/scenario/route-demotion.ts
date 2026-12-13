import type { Promotion } from '@agentdeck/contracts/core/lead';
import { difficultyOf, type DelegationInput } from '../../economy/delegate/index.ts';
import { delegateDemotionOf, type LearnedTable } from '../../economy/learned/index.ts';
import { delegateLabelOf, type DelegateOption } from '../../economy/tier-delegate.ts';
import type { TierInput } from '../../economy/tier.types.ts';

/**
 * Разжалование делегатов шага обучением (этап 18, §3.7, P201) — вход `TierInput.demotedBy`: каждый
 * делегат набора судит `delegateDemotionOf` (тот же, что у экрана маршрутов, `api/learned-rings.ts`)
 * по проекту куска (`TierInput.project`), его роли, CLI, маршруту и модели, которую суд `tier`
 * дал бы делегату (`delegateOptionsOf`: точный шаблон, иначе первая обслуживаемая), с классом этой
 * модели для априора холодного маршрута и трудностью куска (`difficultyOf` — правило суда
 * `delegate`). Окно — `delegation.promotion`, нет — `PROMOTION_DEFAULT` (его даёт вызывающий).
 * Выученное только снимает: годность прочих делегатов не меняется. Нет таблицы, проекта или роли —
 * `undefined` (разжалование не судится, вход суда прежний байт в байт).
 */

export function delegateDemotionsOf(
  table: LearnedTable | null,
  input: TierInput,
  options: readonly DelegateOption[],
  facts: Pick<DelegationInput, 'role' | 'contractComplete' | 'risk' | 'checkCovered' | 'taskClass'>,
  promotion: Promotion,
): Record<string, string> | undefined {
  const project = input.project ?? null;
  const role = facts.role;
  if (table === null || project === null || role === null) return undefined;
  const difficulty = difficultyOf(facts);
  const out: Record<string, string> = {};
  for (const o of options) {
    // Модель не названа — делегат и так пропущен по имени (`no model named`), ключа проб у него нет.
    if (o.unnamed) continue;
    const verdict = delegateDemotionOf(
      table,
      {
        project,
        role,
        adapter: o.route.adapter,
        route: o.route.route.id,
        model: o.model,
        ...(o.capability !== 'unknown' ? { capability: o.capability } : {}),
        difficulty,
      },
      promotion,
    );
    if (verdict.demoted) out[delegateLabelOf(o.route)] = verdict.why;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}
