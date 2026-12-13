import { FUSION_LABELS, FUSION_SLOTS_MAX } from '@agentdeck/contracts/core/fusion';
import { routeLabel } from '../../economy/route-label.ts';
import type { TaskFoldState } from '../../journal/reduce/reduce.types.ts';
import { contourNarrow } from '../../policy/resolve/resolve.ts';
import type { AllowedRoute, ContourPolicy } from '../../policy/resolve/resolve.types.ts';
import { taskDefaultAdapterOf } from '../scenario/judged-set.ts';
import type { FusionPlanner } from './fusion.types.ts';

/**
 * Планировщики слияния (P229a): тройки набора задачи (`task.created.allowedRoutes`) с ролью `plan`,
 * кроме входа CLI самого D (его план — судья), по порядку набора, не больше `FUSION_SLOTS_MAX`.
 * Порядок набора при создании — порядок отметок планировщиков (`launchRouteResolution`), поэтому
 * `C1..C3` идут в порядке отметок. Набор закреплён при создании: перезапуск ядра и правка настройки
 * посреди задачи слоты не двигают. Слоты зависят ещё от D суда шага: вход CLI, ставший D, перестаёт
 * быть планировщиком — поэтому `set-cli` `mode:'default'` на задаче, у которой кандидаты уже
 * шли, отказан, если сдвинул бы слоты (`slotsMovedByDefault`). Контур сужает тройку слота
 * (`slotRouteOf`), а не сдвигает слоты: снятая контуром тройка — пропуск слота с причиной, а не
 * чужой планировщик.
 * Одна функция на число производных шагов (`derive.ts`), пропуск (`skip.ts`) и маршрут слота
 * (обвязка суда `tier`) — иначе пропуск и маршрут разошлись бы на первой правке.
 */
export function fusionPlannersOf(state: TaskFoldState): FusionPlanner[] {
  // D суда шага (правка `set-cli default` поверх `created`), не запись создания.
  const d = taskDefaultAdapterOf(state);
  if (!state.created) return [];
  return plannersOfSet(state.created.allowedRoutes, d);
}

/**
 * Планировщики набора `routes` при D `d` — то же правило, что у задачи; им закрепляется слияние
 * при создании (`lead.fusion` пишется, только если в наборе есть кому планировать).
 */
export function plannersOfSet(
  routes: readonly AllowedRoute[],
  d: string | undefined,
): FusionPlanner[] {
  // Задача до этапа 18 (D не назван): ролей нет, слияния нет.
  if (d === undefined) return [];
  const seen = new Set<string>();
  const out: FusionPlanner[] = [];
  for (const route of routes) {
    if (out.length >= FUSION_SLOTS_MAX) break;
    if (route.roles?.includes('plan') !== true) continue;
    if (route.adapter === d && route.route.kind === 'cli-login') continue;
    const key = `${route.adapter}\u0000${route.route.kind}\u0000${route.route.id}\u0000${route.modelPattern}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const slot = out.length + 1;
    out.push({ slot, label: FUSION_LABELS[slot - 1]!, route });
  }
  return out;
}

/**
 * Сдвинет ли слоты задачи правка «провайдер по умолчанию задачи — `adapter`»: те же планировщики,
 * что `fusionPlannersOf`, до правки и с пробной строкой `defaultAdapter` поверх.
 */
export function slotsMovedByDefault(state: TaskFoldState, adapter: string): boolean {
  const signature = (s: TaskFoldState): string[] =>
    fusionPlannersOf(s).map((p) => `${p.slot}:${plannerLabel(p.route)}`);
  const trial: TaskFoldState = {
    ...state,
    overrides: [
      ...state.overrides,
      {
        seq: state.seq + 1,
        scope: 'task',
        scopeId: state.taskId,
        timing: 'now',
        field: 'defaultAdapter',
        value: adapter,
      },
    ],
  };
  return signature(state).join('|') !== signature(trial).join('|');
}

/** Планировщик слота `slot` (с единицы); `null` — слота нет. */
export function plannerOfSlot(state: TaskFoldState, slot: number): FusionPlanner | null {
  return fusionPlannersOf(state).find((p) => p.slot === slot) ?? null;
}

export type SlotRoute = { ok: true; route: AllowedRoute } | { ok: false; reason: string };

/**
 * Тройка слота под активным контуром: тот же `contourNarrow`, что у набора шага (`required` ведёт
 * её через шлюз, роли едут с ней; шлюз `down` — отказ с причиной контура).
 */
export function slotRouteOf(
  planner: FusionPlanner,
  contour: ContourPolicy | undefined,
  d: string | undefined,
): SlotRoute {
  const narrowed = contourNarrow([planner.route], contour, d);
  if (!narrowed.ok) return { ok: false, reason: narrowed.reason };
  const route = narrowed.set[0];
  return route ? { ok: true, route } : { ok: false, reason: 'contour leaves no route' };
}

/**
 * Подпись тройки в причинах и ответе оценки: `adapter/метка маршрута/pattern`. Метка — та же, что
 * в журнале (`routeLabel`: `cli-login:claude`), а не голый id — иначе строка оценки и строка
 * ленты называют один маршрут по-разному (F-144).
 */
export function plannerLabel(route: AllowedRoute): string {
  return `${route.adapter}/${routeLabel(route.route)}/${route.modelPattern}`;
}
