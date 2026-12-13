import { ROUTE_KINDS } from '@agentdeck/contracts/core/journal';
import {
  delegationAllowSchema,
  launchRowFault,
  type Delegation,
  type DelegationAllow,
  type LaunchRowFault,
  type LeadSettingsPatch,
} from '@agentdeck/contracts/core/lead';
import type { RouteKind } from '@agentdeck/contracts/core/routes';

type RouteGrantRole = DelegationAllow['roles'][number];

/**
 * Маршрут записи так, как его читает ядро (`launch-routes` `allowTriple`): не назван — вход её CLI
 * (`cli-login:<cli>`). Записанный руками `cli-login:qwen` и запись без маршрута — одна и та же.
 */
export const entryRoute = (e: { adapter: string; route?: string | undefined }): string =>
  e.route ?? `cli-login:${e.adapter}`;

/**
 * Строки разрешений делегирования (этап 18, P2): какой CLI через какой маршрут несёт какие роли.
 * Строка — разрешение `lead.delegation.allow` без модели (любая модель маршрута); маршрута нет —
 * собственный вход CLI. Пусто ролей — разрешения нет: схема ядра не принимает разрешение без ролей.
 */
export interface DelegateRow {
  id: string;
  adapter: string;
  /** Маршрут ядра; нет — вход самого CLI (`cli-login`). */
  route?: string;
  /**
   * Путь делегата прогнан вживую. Пока ни одной строки: Claude и Qwen Code доказаны кодом и
   * заглушкой модели; живой прогон (своя модель, вход Qwen Code) записан — флаг строки ставится.
   */
  verified: boolean;
}

export const DELEGATE_ROWS: readonly DelegateRow[] = [
  { id: 'claude-own', adapter: 'claude', route: 'local:own', verified: false },
  { id: 'qwen-own', adapter: 'qwen', route: 'local:own', verified: false },
  { id: 'qwen-login', adapter: 'qwen', verified: false },
];

/** Все роли разрешения делегата в порядке схемы ядра: список берётся из самой схемы, не копия. */
const ROLE_ORDER: readonly RouteGrantRole[] = delegationAllowSchema.shape.roles.element.options;

/**
 * Роли, которые экран ставит галочкой: механика и реализация. Второго ревью среди них нет: шаг
 * второго ревью идёт только в «Максимум качества», а он держит делегирование выключенным, и ядро
 * тогда разрешения не читает — галочка ничего бы не меняла. Записанная руками роль `cross-review`
 * при правке строки сохраняется.
 */
export const GRANT_ROLES: readonly RouteGrantRole[] = ['mechanical', 'implement'];

/** CLI и маршрут строки — без модели: разрешение с моделью строкой не правится, оно своё. */
const onRow = (entry: DelegationAllow, row: DelegateRow): boolean =>
  entry.adapter === row.adapter && entryRoute(entry) === entryRoute(row);
const sameRow = (entry: DelegationAllow, row: DelegateRow): boolean =>
  onRow(entry, row) && entry.model === undefined;

/**
 * Роли строки в действующем разрешении: объединение всех записей строки. Схема ядра повторы
 * пускает, и ядро их роли складывает (`launch-routes`) — экран показывает то же, что ядро разрешит.
 */
export function rolesOfRow(current: Delegation, row: DelegateRow): readonly RouteGrantRole[] {
  const all = current.allow.filter((e) => sameRow(e, row)).flatMap((e) => e.roles);
  return ROLE_ORDER.filter((r) => all.includes(r));
}

/**
 * Поставить или снять роль строки. Раздел пишется целиком (так его читает ядро). Записи строки,
 * сколько бы их ни было, сливаются в одну на месте первой: роль, которой на экране нет (записанное
 * руками второе ревью), остаётся. «Реализация» действует, только когда `delegation.implement`
 * включён (ядро иначе роль отбрасывает): явная галочка «реализация» включает флаг всегда (F-100,
 * F-122 — человек поставил её, чтобы реализация отдавалась); снятие последней «реализации» его
 * выключает. Правка другой роли флаг, записанный руками, не трогает.
 */
export function withGrant(
  patch: LeadSettingsPatch,
  current: Delegation,
  row: DelegateRow,
  role: RouteGrantRole,
  on: boolean,
): LeadSettingsPatch {
  const had = rolesOfRow(current, row);
  const roles = ROLE_ORDER.filter((r) => (r === role ? on : had.includes(r)));
  const entry: DelegationAllow = {
    adapter: row.adapter,
    ...(row.route ? { route: row.route } : {}),
    roles: [...roles],
  };
  const at = current.allow.findIndex((e) => sameRow(e, row));
  const allow = current.allow.flatMap((e, i) => {
    if (!sameRow(e, row)) return [e];
    return i === at && roles.length > 0 ? [entry] : [];
  });
  if (at < 0 && roles.length > 0) allow.push(entry);
  const hasImplement = (list: readonly DelegationAllow[]) =>
    list.some((e) => e.roles.includes('implement'));
  const implement =
    (role === 'implement' && on) ||
    (hasImplement(allow) === hasImplement(current.allow) ? current.implement : hasImplement(allow));
  return { ...patch, delegation: { ...current, allow, implement } };
}

/** Разрешения той же строки, записанные руками с моделью: галочки их не правят, экран их называет. */
export function pinnedOfRow(current: Delegation, row: DelegateRow): readonly DelegationAllow[] {
  return current.allow.filter((e) => onRow(e, row) && e.model !== undefined);
}

/** Разрешения, записанные руками для CLI и маршрута, которых среди строк нет: хранятся, не теряются. */
export function foreignGrants(current: Delegation): readonly DelegationAllow[] {
  return current.allow.filter((e) => !DELEGATE_ROWS.some((row) => onRow(e, row)));
}

/**
 * Что панель знает о строках делегирования. Массив — ответ пришёл; `undefined` — ещё идёт; `null` —
 * запрос не удался (тогда наличие не проверено, и экран так и говорит, а не молчит).
 */
export interface DelegatePresence {
  /** CLI в PATH (детект провайдеров). */
  installed?: readonly string[] | null;
  /** id маршрутов реестра ядра (`GET /v1/routes`). */
  routes?: readonly string[] | null;
  /**
   * Вид маршрута по id, как его называет реестр ядра (`GET /v1/routes`, `kind`); нет — вид читается
   * из начала id (`gateway:corp`), как его строит ядро.
   */
  routeKinds?: Readonly<Record<string, RouteKind>> | null;
  /**
   * Провайдер по умолчанию D, названный ядром (`GET /v1/routes` `defaultAdapter`, F-377):
   * `{ id }` — D; `{ id: null }` — входа CLI нет ни у кого, D нет; `null` — неизвестно (ответ ядра
   * без поля или запрос не удался); `undefined` — ответ ещё идёт. Литерала здесь нет: без входа
   * Claude D — другой CLI.
   */
  defaultAdapter?: { id: string | null } | null;
}

/** D, если ядро его назвало: id, `null` — D нет; `undefined` — не назван (идёт, не пришёл, старое ядро). */
export const defaultOf = (presence: DelegatePresence): string | null | undefined =>
  presence.defaultAdapter ? presence.defaultAdapter.id : undefined;

/** Маршрут строки в реестре ядра: свой маршрут строки или вход её CLI (`cli-login:<cli>`). */
export const routeIdOf = (row: DelegateRow): string => entryRoute(row);

export interface RowMarks {
  /** CLI строки нет в PATH — ядро разрешение отбросит. */
  missing: boolean;
  /** Маршрута строки нет в реестре ядра — ядро разрешение отбросит (`launch-routes`). */
  noRoute: boolean;
  /** Детект CLI не удался — наличие CLI не проверено. */
  cliUnknown: boolean;
  /** Список маршрутов ядра не пришёл — наличие маршрута не проверено. */
  routesUnknown: boolean;
  /** Строка — собственный вход D: ядро его делегатом и планировщиком не берёт. */
  defaultLogin: boolean;
}

/** Ответ пришёл, и id в нём нет. */
const absent = (list: readonly string[] | null | undefined, id: string): boolean =>
  list !== undefined && list !== null && !list.includes(id);

export function rowMarks(presence: DelegatePresence, row: DelegateRow): RowMarks {
  const { installed, routes } = presence;
  const d = defaultOf(presence);
  return {
    missing: absent(installed, row.adapter),
    noRoute: absent(routes, routeIdOf(row)),
    cliUnknown: installed === null,
    routesUnknown: routes === null,
    defaultLogin: typeof d === 'string' && isDefaultOwnLogin(row, d),
  };
}

/**
 * Почему отдать некому: `dead` — у всех записей с механикой или реализацией нет CLI или маршрута в
 * ядре, или маршрут платный либо вход чужого CLI; `no-mechanical` — ни механики, ни действующей
 * реализации нет ни у одной записи (одно второе ревью); `implement-off` — механики нет, а
 * «реализация» отмечена при выключенном флаге `implement` (ядро её снимает); `own-login` — они
 * записаны только для собственного входа провайдера по умолчанию, а его ядро делегатом не считает.
 */
export type IdleCause = 'dead' | 'no-mechanical' | 'implement-off' | 'own-login';

interface EntryLike {
  adapter: string;
  route?: string | undefined;
  model?: string | undefined;
}

const KIND_SET: readonly string[] = ROUTE_KINDS;

/**
 * Вид маршрута для правила набора запуска: реестр ядра (`routeKinds`), иначе начало id. Судится только
 * маршрут, который ядро назвало: список маршрутов не пришёл или id в нём нет — вида нет, а вопрос
 * «маршрута нет в ядре» решают пометки строки.
 */
function routeKindOf(presence: DelegatePresence, id: string): RouteKind | undefined {
  const { routes, routeKinds } = presence;
  if (!routes || !routes.includes(id)) return undefined;
  const named = routeKinds?.[id];
  if (named) return named;
  const head = id.split(':')[0] ?? '';
  return KIND_SET.includes(head) ? (head as RouteKind) : undefined;
}

/**
 * Запись (делегат или планировщик), которую ядро отбросит по маршруту: платный (ключ API, шлюз) или
 * вход чужого CLI. Правило одно с ядром — `launchRowFault` контракта.
 */
export const entryFault = (presence: DelegatePresence, e: EntryLike): LaunchRowFault | null =>
  launchRowFault(e.adapter, entryRoute(e), routeKindOf(presence, entryRoute(e)));

/** Разрешения делегирования, которые ядро отбросит по маршруту (F-113): запись и причина. */
export const droppedGrants = (
  current: Delegation,
  presence: DelegatePresence,
): { entry: DelegationAllow; fault: LaunchRowFault }[] =>
  current.allow.flatMap((entry) => {
    const fault = entryFault(presence, entry);
    return fault ? [{ entry, fault }] : [];
  });

/**
 * «Реализация» отмечена у какой-то записи, а флаг `implement` выключен: ядро роль снимает
 * (`launch-routes`: роли записи без `implement`), и кусок реализации делегату не уходит (F-122).
 */
export const implementOff = (current: Delegation): boolean =>
  !current.implement && current.allow.some((e) => e.roles.includes('implement'));

/** Запись — на собственном входе CLI `d` (модель любая). */
const onLoginOf = (e: EntryLike, d: string): boolean =>
  e.adapter === d && entryRoute(e) === `cli-login:${d}`;

/**
 * Собственный вход провайдера по умолчанию D (его называет ядро, `defaultOf`; F-377 — без входа
 * Claude D другой CLI). Вход D без модели (шаблон `*`) ядро из разрешений пропускает (`launch-routes`:
 * тройка совпала с тройкой D): он и так несёт все роли, делегатом не становится. D через другой
 * маршрут (`claude` через `local:own`) или вход с моделью — делегат со своими ролями.
 */
export const isDefaultOwnLogin = (e: EntryLike, d: string): boolean =>
  onLoginOf(e, d) && (e.model ?? '*') === '*';

/**
 * Планировщик на входе D: ядро его пропускает при любой модели (`launch-routes` сверяет CLI и
 * маршрут, пул слияния — CLI и вид `cli-login`): план D — судья, а не кандидат.
 */
export const isDefaultLoginPlanner = (e: EntryLike, d: string): boolean => onLoginOf(e, d);

/**
 * Есть ли кому отдать кусок; `null` — есть. Каждая запись с «механикой» или «реализацией» — галочка
 * строки, запись руками с моделью, запись для CLI вне строк — судится одинаково: её CLI в PATH и
 * её маршрут (свой или вход CLI) в реестре ядра; не пришедший ответ запись не мертвит. «Реализацию»
 * суд по кускам отдаёт (задача S, риск низкий, пол strong), когда она отмечена и флаг `implement`
 * включён; второе ревью — не кусок работы: делегата оно не даёт.
 */
export function idleCause(current: Delegation, presence: DelegatePresence): IdleCause | null {
  // Роль, по которой суд по кускам что-то отдаёт: механика всегда, реализация — пока включён флаг
  // `implement` (ядро иначе роль отбрасывает); второе ревью — не кусок работы.
  const carries = (e: DelegationAllow): boolean =>
    e.roles.includes('mechanical') || (current.implement && e.roles.includes('implement'));
  const marked = current.allow.filter(carries);
  if (marked.length === 0) return implementOff(current) ? 'implement-off' : 'no-mechanical';
  // Вход D отделяется, только когда ядро D назвало: неизвестный D не угадывается (строка D на
  // экране тогда говорит «неизвестно»), а при D = null собственного входа D нет ни у кого.
  const d = defaultOf(presence);
  const mechanical =
    typeof d === 'string' ? marked.filter((e) => !isDefaultOwnLogin(e, d)) : marked;
  if (mechanical.length === 0) return 'own-login';
  const live = mechanical.some(
    (e) =>
      !absent(presence.installed, e.adapter) &&
      !absent(presence.routes, entryRoute(e)) &&
      entryFault(presence, e) === null,
  );
  return live ? null : 'dead';
}
