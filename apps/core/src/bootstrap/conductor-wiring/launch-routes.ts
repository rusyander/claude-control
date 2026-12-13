import type { Fusion } from '@agentdeck/contracts/core/fusion';
import { ROUTE_GRANT_ROLES } from '@agentdeck/contracts/core/journal';
import {
  launchRowFault,
  type Delegation,
  type LaunchRowFault,
} from '@agentdeck/contracts/core/lead';
import type { Route } from '@agentdeck/contracts/core/routes';
import type { AdapterRegistry } from '../../adapters/index.ts';
import { cliLoginRouteId } from '../../routes/cli-login/cli-login.ts';
import type { RouteRegistry } from '../../routes/registry.ts';
import { resolveAllowedRoutes } from '../../policy/resolve/resolve.ts';
import type {
  AllowedRoute,
  AllowedSetResolution,
  GrantRole,
  RouteNarrowing,
} from '../../policy/resolve/resolve.types.ts';
import type { LaunchRouteSet } from './launch-routes.types.ts';

/**
 * Разрешённый набор новой задачи (этап 18, §3.4; 11 §Policy «выбор запуска + вход этого CLI») —
 * первый производственный вызов `resolveAllowedRoutes`.
 *
 * Провайдер по умолчанию D — первый переходник реестра с настроенным входом CLI (Claude: выбора CLI
 * в теле оценки нет, а панель закрепляет CLI чата отдельной командой `set-cli`). Его вход — выбор
 * уровня 2 со всеми ролями. Входы других CLI входят только как `cross-review`: второе ревью на
 * другом семействе моделей (Z15) работает, а работа на них сама не уходит — до этапа 18 туда
 * уводили равенство цены и порядок реестра, стоило окну Claude отказать (G9). Разрешения
 * `lead.delegation.allow` добавляют свои роли, только когда делегирование включено; реализация —
 * только при `delegation.implement`. Ключ API и шлюз сюда не попадают никогда (подписка раньше
 * платного) — их добавляет только человек живой командой `set-route`.
 */

const LAUNCH_LEVEL = 2;

const tripleKey = (r: AllowedRoute): string =>
  `${r.adapter}\u0000${r.route.kind}\u0000${r.route.id}\u0000${r.modelPattern}`;

/** Вход CLI каждого переходника, чей маршрут `cli-login` настроен, — в порядке реестра. */
export function cliLogins(
  adapters: Pick<AdapterRegistry, 'ids'>,
  routes: RouteRegistry | undefined,
): AllowedRoute[] {
  if (!routes) return [];
  const out: AllowedRoute[] = [];
  for (const adapter of adapters.ids()) {
    const route = routes.get(cliLoginRouteId(adapter));
    if (route?.kind !== 'cli-login') continue;
    out.push({ adapter, route: { kind: route.kind, id: route.id }, modelPattern: '*' });
  }
  return out;
}

/**
 * Провайдер по умолчанию D этой загрузки: первый переходник реестра с входом CLI — тот же выбор,
 * что у набора новой задачи (`launchRouteResolution`). `null` — входа CLI нет ни у кого. Панель
 * читает его из `/v1/routes` (F-377): с другим первым входом (нет входа Claude) D — другой CLI.
 */
export function defaultAdapterOf(
  adapters: Pick<AdapterRegistry, 'ids'>,
  routes: RouteRegistry | undefined,
): string | null {
  return cliLogins(adapters, routes)[0]?.adapter ?? null;
}

/** Почему строка настройки в набор не вошла: правило маршрута (контракт — его читает и экран) или роль. */
export type DroppedReason = LaunchRowFault | 'unknown-route' | 'implement-off';

/** Строка настройки, которую набор запуска не взял: откуда, чья и по какой причине. */
export interface DroppedRow {
  source: 'delegation' | 'fusion';
  adapter: string;
  route: string;
  reason: DroppedReason;
}

/**
 * Маршрут строки настройки, годный набору запуска (F-37, F-148): известный реестру; не платный
 * (ключ API и шлюз — только живой командой `set-route`, подписка раньше платного); не вход чужого
 * CLI (`cli-login:qwen` у переходника `claude` — бессмыслица, которую пул слияния отбросил бы иначе).
 * Правило вида — `launchRowFault` контракта: экран настроек судит строку тем же.
 */
function launchRowOf(
  adapter: string,
  routeId: string | undefined,
  routes: RouteRegistry,
): { route: Route } | { dropped: Exclude<DroppedReason, 'implement-off'> } {
  const route = routes.get(routeId ?? cliLoginRouteId(adapter));
  if (!route) return { dropped: 'unknown-route' };
  const fault = launchRowFault(adapter, route.id, route.kind);
  return fault ? { dropped: fault } : { route };
}

const launchRouteOf = (
  adapter: string,
  routeId: string | undefined,
  routes: RouteRegistry,
): Route | null => {
  const row = launchRowOf(adapter, routeId, routes);
  return 'route' in row ? row.route : null;
};

/** Разрешение делегирования — тройкой с ролями; маршрут, которого реестр не знает, не входит. */
function allowTriple(
  entry: Delegation['allow'][number],
  delegation: Delegation,
  routes: RouteRegistry,
): AllowedRoute | null {
  const route = launchRouteOf(entry.adapter, entry.route, routes);
  if (!route) return null;
  const roles = entry.roles.filter((r) => r !== 'implement' || delegation.implement);
  if (roles.length === 0) return null;
  return {
    adapter: entry.adapter,
    route: { kind: route.kind, id: route.id },
    modelPattern: entry.model ?? '*',
    roles,
  };
}

export interface LaunchRouteInput {
  adapters: Pick<AdapterRegistry, 'ids'>;
  routes: RouteRegistry | undefined;
  /** Действующее делегирование (`delegationOf`); выключено — разрешения не читаются. */
  delegation: Delegation;
  /**
   * Действующее слияние планов (`fusionOf`, P229); нет или выключено — планировщики не читаются.
   * Каждый планировщик — тройка с ролью `plan` (маршрут по умолчанию — вход его CLI).
   */
  fusion?: Fusion;
  /** Уровни 3–5 (файлы проекта): только сужают. В P0 записанного ключа нет — пусто. */
  narrowings?: readonly RouteNarrowing[];
}

/** Планировщик слияния — тройкой с ролью `plan`; маршрут, которого реестр не знает, не входит. */
function plannerTriple(
  planner: Fusion['planners'][number],
  routes: RouteRegistry,
): AllowedRoute | null {
  const route = launchRouteOf(planner.adapter, planner.route, routes);
  if (!route) return null;
  return {
    adapter: planner.adapter,
    route: { kind: route.kind, id: route.id },
    modelPattern: planner.model ?? '*',
    roles: ['plan'],
  };
}

export function launchRouteResolution(input: LaunchRouteInput): AllowedSetResolution | null {
  const logins = cliLogins(input.adapters, input.routes);
  // D — первый вход (`defaultAdapterOf` читает тот же порядок для панели).
  const d = logins[0];
  if (!d || !input.routes) return null;
  const grants = new Map<string, AllowedRoute>();
  const add = (triple: AllowedRoute, roles: readonly GrantRole[], last = false): void => {
    const key = tripleKey(triple);
    const had = grants.get(key)?.roles ?? [];
    const merged = ROUTE_GRANT_ROLES.filter((r) => had.includes(r) || roles.includes(r));
    // `Map` держит место первой вставки; тройка, которой место задаёт отметка, переносится в конец.
    if (last) grants.delete(key);
    grants.set(key, { ...triple, roles: merged });
  };
  for (const login of logins.slice(1)) add(login, ['cross-review']);
  if (input.delegation.enabled)
    for (const entry of input.delegation.allow) {
      const triple = allowTriple(entry, input.delegation, input.routes);
      // Вход CLI самого D несёт все роли — разрешение его не сужает; D через другой маршрут
      // (`claude` через `local:own`) — делегат со своими ролями (этап 18 P1).
      if (!triple?.roles || tripleKey(triple) === tripleKey(d)) continue;
      add(triple, triple.roles);
    }
  // Планировщики слияния (P229a): план D — судья, поэтому вход самого D планировщиком не бывает.
  // Слот `Ck` — `k`-я тройка с ролью `plan` в наборе (`plannersOfSet`), а набор пишется в порядке
  // этих вставок: планировщик встаёт в порядке отметок и там, где его тройка уже стояла вторым
  // ревью или делегатом (F-36, F-37) — иначе «порядок отметок = порядок слотов» не держится.
  if (input.fusion?.enabled)
    for (const planner of input.fusion.planners) {
      const triple = plannerTriple(planner, input.routes);
      if (!triple || (triple.adapter === d.adapter && triple.route.id === d.route.id)) continue;
      add(triple, ['plan'], true);
    }
  const byLogin = new Map(logins.map((l) => [l.adapter, l]));
  return resolveAllowedRoutes({
    launch: [d],
    defaultAdapter: d.adapter,
    cliLoginOf: (adapter) => byLogin.get(adapter),
    grants: [...grants.values()],
    narrowings: input.narrowings ?? [],
  });
}

/**
 * Строки настройки, которых набор запуска не взял (F-113): записанные руками на платном маршруте,
 * на входе чужого CLI или на маршруте вне реестра, а также «реализация» без `delegation.implement`.
 * Экран настроек называет те же строки тем же правилом; вызывающий записывает их в заметку загрузки,
 * чтобы отброшенная строка не молчала (как отказ решателя, F-206). Читаются только включённые разделы:
 * выключенное делегирование и слияние строк не читают вовсе.
 */
export function droppedRowsOf(input: LaunchRouteInput): DroppedRow[] {
  const { routes } = input;
  if (!routes || !cliLogins(input.adapters, routes)[0]) return [];
  const out: DroppedRow[] = [];
  if (input.delegation.enabled)
    for (const entry of input.delegation.allow) {
      const row = launchRowOf(entry.adapter, entry.route, routes);
      const named = {
        source: 'delegation' as const,
        adapter: entry.adapter,
        route: entry.route ?? cliLoginRouteId(entry.adapter),
      };
      if ('dropped' in row) out.push({ ...named, reason: row.dropped });
      else if (allowTriple(entry, input.delegation, routes) === null)
        out.push({ ...named, reason: 'implement-off' });
    }
  if (input.fusion?.enabled)
    for (const planner of input.fusion.planners) {
      const row = launchRowOf(planner.adapter, planner.route, routes);
      if ('dropped' in row)
        out.push({
          source: 'fusion',
          adapter: planner.adapter,
          route: planner.route ?? cliLoginRouteId(planner.adapter),
          reason: row.dropped,
        });
    }
  return out;
}

/**
 * Набор для `task.created`: тройки, уровень и D. Входа CLI нет ни у одного переходника — набор
 * пуст и D не назван (как до этапа 18: оценка честно откажет на предпроверке дороги `route`).
 */
export function launchRouteSet(input: LaunchRouteInput): LaunchRouteSet {
  const resolution = launchRouteResolution(input);
  if (resolution === null) return { routes: [], level: LAUNCH_LEVEL };
  // Отказ не теряется в пустом наборе: код и причины едут в набор, вызывающий называет их (F-206).
  if (resolution.kind === 'refused')
    return {
      routes: [],
      level: LAUNCH_LEVEL,
      refused: { code: resolution.code, reasons: resolution.reasons },
    };
  return {
    routes: resolution.allowedRoutes,
    level: resolution.sourceLevel,
    ...(resolution.defaultAdapter ? { defaultAdapter: resolution.defaultAdapter } : {}),
  };
}
