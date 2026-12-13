import { ROUTE_GRANT_ROLES } from '@agentdeck/contracts/core/journal';
import { gatewayRouteId } from '../../routes/gateway/gateway.ts';
import type {
  AllowedRoute,
  AllowedSetEntry,
  AllowedSetInput,
  AllowedSetResolution,
  ContourPolicy,
  GrantRole,
  RouteNarrowing,
} from './resolve.types.ts';

/**
 * Разрешённый набор маршрутов задачи — ключ `policy/resolve` (06 §Precedence, 11 §Policy, P118).
 *
 * Порядок уровней и почему он такой:
 * 1. База — уровень 2: выбор человека при запуске + вход CLI каждого выбранного переходника
 *    (подписка всегда рядом с выбранным, 11 §Policy «subscription before paid»).
 * 2. Платформа (уровень 1): активный контур в режиме `required` сводит КАЖДУЮ тройку к своему
 *    шлюзу; шлюз лежит — ОТКАЗ, облако вендора не берётся никогда (утечка мимо контура).
 *    Применяется до уровней 3–5: «только локальная» проекта поверх обязательного контура должна
 *    стать названным отказом, а не тихой локальной моделью мимо правила компании.
 * 3. Уровни 3–5 только СУЖАЮТ: тройка слоя вне текущего набора — расширение, отвергается с
 *    именем (R:S2-18); сужение шаблона модели применяется; сужение в пустоту — отказ.
 *
 * Расширить набор может только уровень 2 — живой командой `set-route` или разрешениями ролей
 * (`grants`, этап 18: входы других CLI для второго ревью, `lead.delegation.allow`). Роли тройки
 * уровни 3–5 тоже только сужают.
 */

const label = (route: AllowedRoute): string =>
  `${route.adapter}/${route.route.id}/${route.modelPattern}`;

function globRegex(pattern: string): RegExp {
  const parts = pattern.split('*').map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&'));
  return new RegExp(`^${parts.join('.*')}$`);
}

/**
 * Покрывает ли шаблон `wide` всё, что покрывает `narrow`: сам `narrow` (со звёздочками как
 * символами) подходит под `wide`. Для звёздочек в хвосте — точно; иначе — с запасом в сторону
 * «не покрывает», то есть в сторону отказа, а не расширения.
 */
export function patternCovers(wide: string, narrow: string): boolean {
  if (wide === narrow || wide === '*') return true;
  return globRegex(wide).test(narrow);
}

function sameRoute(a: AllowedRoute, b: AllowedRoute): boolean {
  return a.adapter === b.adapter && a.route.kind === b.route.kind && a.route.id === b.route.id;
}

export function routeCovers(wide: AllowedRoute, narrow: AllowedRoute): boolean {
  return sameRoute(wide, narrow) && patternCovers(wide.modelPattern, narrow.modelPattern);
}

/** Все роли тройки по порядку схемы: список вручную терял бы новую роль (`plan`, P229) молча. */
const ALL_GRANT_ROLES: readonly GrantRole[] = ROUTE_GRANT_ROLES;

/**
 * Одна и та же тройка дважды (две тройки набора сузились к одной, контур свёл два маршрута к
 * шлюзу): роли складываются, а не берутся у первой. Иначе роль, выданная одной из них (запись
 * делегата с закреплённой моделью рядом со входом `*` второго ревью), пропадала бы молча.
 * Тройка без ролей — все роли, когда она D или D не назван; чужая без ролей — второе ревью.
 */
function joinRoles(a: AllowedRoute, b: AllowedRoute, d: string | undefined): AllowedRoute {
  const all = (r: AllowedRoute): boolean =>
    r.roles === undefined && (d === undefined || r.adapter === d);
  const { roles: _roles, ...bare } = a;
  if (all(a) || all(b)) return bare;
  const ra = a.roles ?? ['cross-review'];
  const rb = b.roles ?? ['cross-review'];
  return { ...bare, roles: ALL_GRANT_ROLES.filter((r) => ra.includes(r) || rb.includes(r)) };
}

function dedup(routes: readonly AllowedRoute[], d?: string): AllowedRoute[] {
  const at = new Map<string, number>();
  const out: AllowedRoute[] = [];
  for (const route of routes) {
    const key = `${route.adapter}\u0000${route.route.kind}\u0000${label(route)}`;
    const i = at.get(key);
    if (i === undefined) {
      at.set(key, out.length);
      out.push(route);
    } else out[i] = joinRoles(out[i] as AllowedRoute, route, d);
  }
  return out;
}

/** Роли, которые набор уже держит за тройкой `wanted`: все тройки, что её покрывают, вместе. */
function heldRoles(
  set: readonly AllowedRoute[],
  wanted: AllowedRoute,
  d: string | undefined,
): readonly GrantRole[] | null {
  const held = new Set<GrantRole>();
  for (const have of set) {
    if (!routeCovers(have, wanted)) continue;
    const roles = rolesAt(have, d);
    if (roles === null) return null;
    for (const r of roles) held.add(r);
  }
  return ALL_GRANT_ROLES.filter((r) => held.has(r));
}

/** `have` держит каждую роль `want` (`null` — все роли). */
function rolesHold(have: readonly GrantRole[] | null, want: readonly GrantRole[] | null): boolean {
  if (have === null) return true;
  return want !== null && want.every((r) => have.includes(r));
}

/**
 * Действующие роли тройки при провайдере по умолчанию `d` (тот же вывод, что у суда `tier`):
 * `null` — все, включая роли ведущего (тройка D или D не назван). Правило то же, что
 * `rolesOf` в `economy/route-grants.ts` (`'all'` там — `null` здесь); часть `policy` не зовёт
 * `economy` (`core-parts-apart`), поэтому равенство держит тест `roles-parity.test.ts`.
 */
export function rolesAt(route: AllowedRoute, d: string | undefined): readonly GrantRole[] | null {
  if (d === undefined) return null;
  // Тройка D без ролей — все роли; с ролями (делегат через D, этап 18 P1) — только свои.
  if (route.adapter === d && route.roles === undefined) return null;
  return route.roles ?? ['cross-review'];
}

/**
 * Тройка слоя поверх тройки набора: роли слоя только сужают. Роль сверх тех, что набор держит за
 * этой тройкой (`haveRoles` — все покрывающие тройки вместе: вход `*` второго ревью и запись
 * делегата с закреплённой моделью), — отвергнута с именем, тройка остаётся со своими ролями; роли
 * у тройки D не сужаются (роли ведущего на D).
 */
function keepWithRoles(
  have: AllowedRoute,
  wanted: AllowedRoute,
  haveRoles: readonly GrantRole[] | null,
  layer: RouteNarrowing,
  applied: AllowedSetEntry[],
  rejected: AllowedSetEntry[],
  d: string | undefined,
): AllowedRoute {
  const { roles: wantedRoles, ...bare } = wanted;
  const keep = (roles: readonly GrantRole[] | undefined): AllowedRoute =>
    roles === undefined ? bare : { ...bare, roles: [...roles] };
  if (wantedRoles === undefined) return keep(have.roles);
  const path = `routes.${label(bare)}.roles`;
  if (haveRoles === null) {
    rejected.push({
      level: layer.level,
      path,
      reason:
        d === undefined
          ? `${layer.source}: the task names no default provider, roles are not judged (the route keeps every role)`
          : `${layer.source}: roles of the default provider's routes are not narrowed (every lead role stays on it)`,
    });
    return keep(have.roles);
  }
  const wider = wantedRoles.filter((r) => !haveRoles.includes(r));
  if (wider.length > 0) {
    rejected.push({
      level: layer.level,
      path,
      reason: `${layer.source}: adds role ${wider.join(', ')} beyond ${haveRoles.join(', ')} (only level 2 widens)`,
    });
    return keep(have.roles);
  }
  if (wantedRoles.length < haveRoles.length)
    applied.push({
      level: layer.level,
      path,
      reason: `${layer.source}: roles narrowed to ${wantedRoles.join(', ') || 'none'}`,
    });
  return keep(ALL_GRANT_ROLES.filter((r) => wantedRoles.includes(r)));
}

/** Слой уровня 3–5 над текущим набором: что осталось, что применено, что отвергнуто. */
function narrow(
  current: readonly AllowedRoute[],
  layer: RouteNarrowing,
  d?: string,
): { next: AllowedRoute[]; applied: AllowedSetEntry[]; rejected: AllowedSetEntry[] } {
  const applied: AllowedSetEntry[] = [];
  const rejected: AllowedSetEntry[] = [];
  let next = [...current];
  if (layer.routes) {
    const offered = layer.routes.filter((wanted) => {
      if (next.some((have) => routeCovers(have, wanted))) return true;
      rejected.push({
        level: layer.level,
        path: `routes.${label(wanted)}`,
        reason: `${layer.source}: adds a route outside the allowed set (only level 2 widens)`,
      });
      return false;
    });
    const kept: AllowedRoute[] = [];
    for (const have of next) {
      // Пересечение: тройка слоя уже тройки набора — сужает её шаблон; шире (слой назвал вход
      // `*`, в наборе ещё и запись делегата на `qwen-coder`) — тройка набора остаётся своим
      // шаблоном, а не теряется оттого, что слой назвал маршрут целиком.
      const inside = offered.flatMap((wanted) => {
        if (routeCovers(have, wanted)) return [wanted];
        return routeCovers(wanted, have) ? [{ ...wanted, modelPattern: have.modelPattern }] : [];
      });
      if (inside.length === 0) {
        applied.push({
          level: layer.level,
          path: `routes.${label(have)}`,
          reason: `${layer.source}: not in the layer's list, narrowed away`,
        });
        continue;
      }
      for (const wanted of inside) {
        if (wanted.modelPattern !== have.modelPattern) {
          applied.push({
            level: layer.level,
            path: `routes.${label(have)}`,
            reason: `${layer.source}: model pattern narrowed to ${wanted.modelPattern}`,
          });
        }
        const route = keepWithRoles(
          have,
          wanted,
          heldRoles(next, wanted, d),
          layer,
          applied,
          rejected,
          d,
        );
        // Тройка без единой роли (слой сузил роли чужой тройки до `[]`) ничего не пускает: она уходит из
        // набора, иначе отказ «сужено до пустого» (`resolveAllowedRoutes`) не увидел бы пустоты.
        if (route.roles?.length === 0) continue;
        kept.push(route);
      }
    }
    next = dedup(kept, d);
  }
  if (layer.kinds) {
    const kinds = layer.kinds;
    next = next.filter((have) => {
      if (kinds.includes(have.route.kind)) return true;
      applied.push({
        level: layer.level,
        path: `routes.${label(have)}`,
        reason: `${layer.source}: only ${kinds.join(', ')} routes`,
      });
      return false;
    });
  }
  // Две тройки набора под одной тройкой слоя называют одно и то же — строка одна.
  return { next, applied: unique(applied), rejected: unique(rejected) };
}

function unique(entries: readonly AllowedSetEntry[]): AllowedSetEntry[] {
  const seen = new Set<string>();
  return entries.filter((e) => {
    const key = `${e.level}\u0000${e.path}\u0000${e.reason}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * `fill` — модель контура по умолчанию для шлюза (s10 G7): судья шага ставит её, только если
 * выбрал этот шлюз с моделью CLI по умолчанию (`model: null`); названная модель остаётся.
 */
export type ContourNarrowing =
  | {
      ok: true;
      set: AllowedRoute[];
      applied: AllowedSetEntry[];
      fill?: { routeId: string; model: string };
    }
  | { ok: false; reason: string };

/**
 * Уровень 1 (06 §Precedence, 11 §Policy): активный контур `required` ведёт каждую тройку через
 * `gateway:<id>` (переходник и шаблон модели те же); шлюз `down` — отказ, облака вендора вместо
 * него не бывает (P118). `best-effort` и «контура нет» набор не трогают. Одна функция на запуск
 * (`resolveAllowedRoutes`) и на суд `tier` шага — иначе два пути разошлись бы на первой правке.
 */
export function contourNarrow(
  set: readonly AllowedRoute[],
  contour: ContourPolicy | undefined,
  // Обязателен (F-337): без провайдера по умолчанию тройка без ролей стала бы «всеми ролями».
  defaultAdapter: string | undefined,
): ContourNarrowing {
  if (contour?.mode !== 'required') return { ok: true, set: [...set], applied: [] };
  if (contour.gateway === 'down')
    return {
      ok: false,
      reason: `contour ${contour.contourId} is required and its gateway is down; the vendor cloud is never taken instead`,
    };
  const gatewayId = gatewayRouteId(contour.contourId);
  const applied: AllowedSetEntry[] = [];
  const next = dedup(
    set.map((have) => {
      if (have.route.kind === 'gateway' && have.route.id === gatewayId) return have;
      applied.push({
        level: 1,
        path: `routes.${label(have)}`,
        reason: `contour ${contour.contourId} is required: goes through ${gatewayId}`,
      });
      // Роли тройки едут с ней через шлюз: делегат D (`local:own` с ролью «механика») без них
      // стал бы тройкой D со всеми ролями — роль ведущего на модели делегата.
      return {
        adapter: have.adapter,
        route: { kind: 'gateway' as const, id: gatewayId },
        modelPattern: have.modelPattern,
        ...(have.roles ? { roles: [...have.roles] } : {}),
      };
    }),
    defaultAdapter,
  );
  const model = contour.model?.trim();
  return {
    ok: true,
    set: next,
    applied,
    ...(model ? { fill: { routeId: gatewayId, model } } : {}),
  };
}

export function resolveAllowedRoutes(input: AllowedSetInput): AllowedSetResolution {
  const applied: AllowedSetEntry[] = [];
  const rejected: AllowedSetEntry[] = [];
  const refuse = (
    code: 'route_unavailable' | 'not_allowed',
    reason: string,
  ): AllowedSetResolution => ({ kind: 'refused', code, reasons: [reason], applied, rejected });

  if (input.launch.length === 0) return refuse('not_allowed', 'no launch choice (level 2)');
  let set = [...input.launch];
  for (const adapter of new Set(input.launch.map((route) => route.adapter))) {
    const login = input.cliLoginOf(adapter);
    if (!login || set.some((have) => routeCovers(have, login))) continue;
    set.push(login);
    applied.push({
      level: 2,
      path: `routes.${label(login)}`,
      reason: `cli-login of ${adapter} joins the launch choice`,
    });
  }
  // Разрешения ролей уровня 2 (этап 18): тройка входит со своими ролями. Пропускается только та,
  // чьи роли уже держит покрывающая тройка набора, — и строкой названо, кем. Покрыта шаблоном, но
  // ролей не держит (вход `*` второго ревью и запись механики на `qwen-coder`) — входит отдельной
  // тройкой: склеить роли в `*` значило бы выдать механику на любой модели, чего человек не писал.
  const d = input.defaultAdapter;
  for (const grant of input.grants ?? []) {
    const roles = rolesAt(grant, d);
    const path = `routes.${label(grant)}`;
    const holder = set.find(
      (have) => routeCovers(have, grant) && rolesHold(rolesAt(have, d), roles),
    );
    if (holder) {
      applied.push({ level: 2, path, reason: `level 2 grant already held by ${label(holder)}` });
      continue;
    }
    set.push(grant);
    applied.push({
      level: 2,
      path,
      reason: `level 2 grant: ${roles === null ? 'every role' : roles.join(', ')}`,
    });
  }
  set = dedup(set, d);
  let sourceLevel = 2;

  const contoured = contourNarrow(set, input.contour, d);
  if (!contoured.ok) return refuse('route_unavailable', contoured.reason);
  applied.push(...contoured.applied);
  set = contoured.set;
  if (input.contour?.mode === 'required') sourceLevel = 1;

  const layers = [...input.narrowings].sort((a, b) => a.level - b.level);
  for (const layer of layers) {
    const result = narrow(set, layer, input.defaultAdapter);
    applied.push(...result.applied);
    rejected.push(...result.rejected);
    if (result.applied.length > 0 && sourceLevel !== 1) sourceLevel = layer.level;
    set = result.next;
    if (set.length === 0) {
      return refuse('not_allowed', `${layer.source}: narrowed the allowed set to nothing`);
    }
  }
  return {
    kind: 'set',
    allowedRoutes: set,
    sourceLevel,
    ...(input.defaultAdapter === undefined ? {} : { defaultAdapter: input.defaultAdapter }),
    applied,
    rejected,
  };
}
