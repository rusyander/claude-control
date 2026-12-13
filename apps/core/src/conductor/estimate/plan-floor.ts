import type { EstimateReply } from '@agentdeck/contracts/core/estimate';
import type { JournalDataV1 } from '@agentdeck/contracts/core/journal';
import { defaultRoleOf } from '../../economy/tier-ladder.ts';
import type { TierLadder } from '../../economy/tier.types.ts';
import type { LeadSection } from '@agentdeck/contracts/core/lead';
import { resolveLeadSettings } from '@agentdeck/contracts/core/lead-resolve';

/**
 * Пол модели шага плана (P213, D2): выбор закрепляется при создании КАЖДОЙ задачи и пишется в
 * `task.created` — маршрутизация читает только его, так что идущая задача держит свой пол, а
 * правка настроек действует с новой задачи. Источник — действующие настройки ведущего: профиль,
 * умолчания машины, правка проекта (поле одинаково во всех профилях — выбор профиля проектом его
 * не перебивает).
 */
export type PlanFloorPin = NonNullable<JournalDataV1['task.created']['planFloor']>;

/** Закреплённый пол задачи; раздел `lead` — как его прочёл порт среды (нет — одни умолчания). */
export function pinPlanFloor(
  section: LeadSection | undefined,
  repoKey: string | null,
): PlanFloorPin {
  const lead = resolveLeadSettings({ section, repoKey, machine: {} });
  return { choice: lead.settings.planFloor, source: lead.sources.planFloor };
}

/**
 * Пол плана в ответе оценки — строкой журнала на создании (как числа оценки): повтор того же
 * `cmdId` отвечает тем же блоком, а не пересчётом по лестницам другой загрузки.
 */
export const PLAN_FLOOR_SIGNAL = 'estimate-plan-floor';

type PlanFloorReply = NonNullable<EstimateReply['planFloor']>;

/**
 * Блок ответа: только когда в сценарии есть шаг роли «план» (иначе полу нечего держать); пол —
 * на каждом CLI разрешённых троек задачи, в порядке первого появления. CLI без лестницы или без
 * пола — модель и усилие `null` (модель CLI по умолчанию).
 */
export function planFloorReply(
  pin: PlanFloorPin,
  stepKinds: readonly string[],
  adapters: readonly string[],
  ladders: Readonly<Record<string, TierLadder>>,
): PlanFloorReply | null {
  if (!stepKinds.some((kind) => defaultRoleOf(kind) === 'plan')) return null;
  const floors = [...new Set(adapters)].map((adapter) => {
    const floor = ladders[adapter]?.planFloor;
    return {
      adapter,
      model: floor?.[pin.choice] ?? null,
      effort: floor ? floor.effort : null,
    };
  });
  return { choice: pin.choice, source: pin.source, floors };
}

/** Блок из строки журнала; нечитаемо — блока нет. */
export function planFloorOfDetail(detail: string): PlanFloorReply | undefined {
  try {
    const v = JSON.parse(detail) as PlanFloorReply;
    return typeof v.choice === 'string' && Array.isArray(v.floors) ? v : undefined;
  } catch {
    return undefined;
  }
}
