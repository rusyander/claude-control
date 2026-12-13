import type { ConfigView } from '@agentdeck/contracts/core/config';
import {
  FUSION_SLOTS_MAX,
  type Fusion,
  type FusionPlanner,
} from '@agentdeck/contracts/core/fusion';
import type { LaunchRowFault, LeadSettingsPatch } from '@agentdeck/contracts/core/lead';
import { fusionOf } from '@agentdeck/contracts/core/lead-resolve';
import {
  defaultOf,
  DELEGATE_ROWS,
  entryFault,
  entryRoute,
  isDefaultLoginPlanner,
  type DelegatePresence,
  type DelegateRow,
} from './delegationGrants';
import { MACHINE_SCOPE, sectionWith, type LeadScope } from './leadSettings';

/**
 * Слияние планов на экране запуска (этап 18, P229): выключатель уровня и строки планировщиков.
 * Строки — те же CLI и маршруты, что у делегирования (`DELEGATE_ROWS`): планировщик — CLI и маршрут
 * без модели. Действующее значение считает резолвер ядра (`fusionOf`), поэтому экран показывает то,
 * по чему ядро закрепит слияние при создании задачи.
 */

/** Действующее слияние с черновиком уровня: проект поверх машины, нет записи — выключено. */
export function fusionWith(
  view: ConfigView | undefined,
  scope: LeadScope,
  patch: LeadSettingsPatch,
): Fusion {
  return fusionOf({
    section: sectionWith(view?.doc.lead, scope, patch),
    repoKey: scope === MACHINE_SCOPE ? null : scope,
  }).fusion;
}

/** Строки, которые экран предлагает в планировщики. */
export const PLANNER_ROWS: readonly DelegateRow[] = DELEGATE_ROWS;

const onRow = (p: FusionPlanner, row: DelegateRow): boolean =>
  p.adapter === row.adapter && entryRoute(p) === entryRoute(row) && p.model === undefined;

/** Строка выбрана планировщиком. */
export const plannerPicked = (fusion: Fusion, row: DelegateRow): boolean =>
  fusion.planners.some((p) => onRow(p, row));

/** Больше планировщиков не поставить: слотов кандидатов не больше трёх. */
export const plannersFull = (fusion: Fusion): boolean => fusion.planners.length >= FUSION_SLOTS_MAX;

/** Планировщики, записанные руками (с моделью или вне строк): галочки их не правят и не стирают. */
export const foreignPlanners = (fusion: Fusion): readonly FusionPlanner[] =>
  fusion.planners.filter((p) => !PLANNER_ROWS.some((row) => onRow(p, row)));

/**
 * Планировщики, которых ядро не берёт: вход самого провайдера по умолчанию (его план — судья, пул
 * кандидатов его пропускает, `conductor/fusion/pool.ts`). Запись занимает слот схемы, а кандидата не даёт.
 * D называет ядро (`defaultOf`); не назван — пропуск не утверждается.
 */
export function ignoredPlanners(
  fusion: Fusion,
  presence: DelegatePresence,
): readonly FusionPlanner[] {
  const d = defaultOf(presence);
  return typeof d === 'string' ? fusion.planners.filter((p) => isDefaultLoginPlanner(p, d)) : [];
}

/**
 * Планировщики, которых ядро не берёт по маршруту (F-113): платный (ключ API, шлюз) или вход чужого
 * CLI — правило набора запуска, то же, что у разрешений делегирования. Запись занимает слот схемы и
 * кандидата не даёт; экран называет её, а не обещает слияние.
 */
export const droppedPlanners = (
  fusion: Fusion,
  presence: DelegatePresence,
): readonly { planner: FusionPlanner; fault: LaunchRowFault }[] =>
  fusion.planners.flatMap((planner) => {
    const fault = entryFault(presence, planner);
    return fault ? [{ planner, fault }] : [];
  });

/** Выключатель слияния: раздел пишется целиком; выключение планировщиков не стирает. */
export function withFusionOn(
  patch: LeadSettingsPatch,
  current: Fusion,
  on: boolean,
): LeadSettingsPatch {
  return { ...patch, fusion: { ...current, enabled: on } };
}

/**
 * Поставить или снять планировщика строки. Новый идёт в конец списка (порядок списка — порядок
 * слотов C1..C3); четвёртого схема ядра не примет, поэтому при полном списке галочка не ставится.
 * Уже стоящий на повторную галочку не двигается: его слот остаётся.
 */
export function withPlanner(
  patch: LeadSettingsPatch,
  current: Fusion,
  row: DelegateRow,
  on: boolean,
): LeadSettingsPatch {
  if (on && plannerPicked(current, row)) return { ...patch, fusion: { ...current } };
  const rest = current.planners.filter((p) => !onRow(p, row));
  const entry: FusionPlanner = { adapter: row.adapter, ...(row.route ? { route: row.route } : {}) };
  const planners = on && rest.length < FUSION_SLOTS_MAX ? [...rest, entry] : rest;
  return { ...patch, fusion: { ...current, planners } };
}
