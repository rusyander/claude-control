import type { RouteGrantRole } from '@agentdeck/contracts/core/journal';
import { defaultRoleOf } from './tier-ladder.ts';
import { overrideFor } from './tier-override.ts';
import type { AllowedRoute, TierInput } from './tier.types.ts';
import type { DefaultProvider, GrantIds, GrantSplit, RequiredGrant } from './route-grants.types.ts';

/**
 * Роли троек разрешённого набора (этап 18, §3.4) — одна функция на суд `tier` и на судью формы
 * второго ревью (`conductor/next/lead-gate.ts`): иначе пропуск второго ревью и выбор его маршрута
 * разошлись бы на первой правке.
 *
 * Провайдер по умолчанию D: строка `defaultAdapter` (`set-cli` `mode:'default'`), иначе
 * `task.created.defaultAdapter`. Тройка D без `roles` несёт все роли; тройка с `roles` — только
 * свои, и D тут не исключение (этап 18 P1: `claude` через `local:own` с ролью `mechanical` —
 * делегат, а не маршрут ведущего); чужая без `roles` — только `cross-review` (второе ревью на
 * другом семействе, Z15). D не назван (задача до этапа 18) — все роли у всех: суд прежний байт в
 * байт. Закрепление CLI человеком (`adapter`, `mode:'pin'`) судит роли тем же порядком, но
 * относительно закреплённого CLI (он D для своих троек): человек закрепил CLI, а не локальную
 * модель его делегата, так что тройка закреплённого CLI с ограниченными ролями остаётся делегатом.
 * Тройки других CLI закрепление не судит — их отсекает выбор переходника.
 *
 * P195: тройка с ограниченными ролями, которая пускает механику или реализацию, — делегат. Шаг
 * берёт её только по вердикту `delegate` суда `economy/delegate`; без него она отложена с причиной,
 * а не выбрана по цене (иначе кусок ушёл бы с D без решения о трудности).
 */

export function defaultProviderOf(
  input: Pick<TierInput, 'overrides' | 'defaultAdapter'>,
  ids: GrantIds,
): DefaultProvider {
  const marked = overrideFor(input.overrides, 'defaultAdapter', ids);
  if (marked.value !== null) return { adapter: marked.value, from: 'default-override' };
  if (input.defaultAdapter !== undefined) return { adapter: input.defaultAdapter, from: 'task' };
  return { adapter: undefined, from: 'none' };
}

/** Роли тройки при провайдере по умолчанию `d`; `all` — все, включая роли ведущего. */
export function rolesOf(
  entry: AllowedRoute,
  d: string | undefined,
): 'all' | readonly RouteGrantRole[] {
  if (d === undefined) return 'all';
  if (entry.adapter === d && entry.roles === undefined) return 'all';
  return entry.roles ?? ['cross-review'];
}

/**
 * Что шаг требует: план-кандидат слияния — `plan` (P229a); второе ревью — `cross-review`; механика
 * и реализация — свою роль; прочее — `lead`.
 */
export function requiredGrantOf(
  input: Pick<TierInput, 'avoidAdapter' | 'role' | 'stepKind' | 'fusionSlot'>,
): RequiredGrant {
  if (input.fusionSlot !== undefined) return 'plan';
  if (input.avoidAdapter !== undefined) return 'cross-review';
  const role = input.role !== undefined ? input.role : defaultRoleOf(input.stepKind);
  return role === 'mechanical' || role === 'implement' ? role : 'lead';
}

export function grants(entry: AllowedRoute, d: string | undefined, need: RequiredGrant): boolean {
  const roles = rolesOf(entry, d);
  if (roles === 'all') return true;
  return need !== 'lead' && roles.includes(need);
}

/**
 * Тройки, которые шаг может взять по ролям, отброшенные с причиной и делегаты (тройки с
 * ограниченными ролями, пускающие роль шага): их берёт только вердикт `delegate`. Задача до этапа
 * 18 (D не назван) — ничего не отброшено.
 */
export function grantFilter(
  input: Pick<
    TierInput,
    'overrides' | 'defaultAdapter' | 'avoidAdapter' | 'role' | 'stepKind' | 'fusionSlot'
  >,
  routes: readonly AllowedRoute[],
  ids: GrantIds,
  label: (r: AllowedRoute) => string,
): GrantSplit {
  const d = defaultProviderOf(input, ids);
  if (d.adapter === undefined)
    return { granted: [...routes], ungranted: [], delegates: [], reasons: [] };
  // Закрепление CLI человеком (ревью этапа 18, F-18/F-22): роли троек закреплённого CLI судятся
  // относительно него самого, а не снимаются — иначе тройка D с ролью `mechanical` брала бы ревью и
  // план без вердикта `delegate`. Маршруты других CLI закрепление отсекает выбором переходника.
  const pin = overrideFor(input.overrides, 'adapter', ids).value;
  const dEff = pin ?? d.adapter;
  const need = requiredGrantOf(input);
  const granted: AllowedRoute[] = [];
  const ungranted: AllowedRoute[] = [];
  const delegates: AllowedRoute[] = [];
  const reasons: string[] = [];
  for (const r of routes) {
    if (pin !== null && r.adapter !== pin) {
      granted.push(r);
      continue;
    }
    if (grants(r, dEff, need)) {
      // Второе ревью и план-кандидат берут чужую тройку по её роли; делегат — только механика и
      // реализация.
      if (need === 'cross-review' || need === 'plan' || rolesOf(r, dEff) === 'all') granted.push(r);
      else delegates.push(r);
      continue;
    }
    ungranted.push(r);
    const roles = rolesOf(r, dEff) as readonly RouteGrantRole[];
    reasons.push(
      `route ${label(r)} not granted for ${need === 'lead' ? 'a lead role' : need}: ${roles.join(', ')} only (default provider ${dEff})`,
    );
  }
  return { granted, ungranted, delegates, reasons };
}
