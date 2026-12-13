import type { CapabilityClass } from '@agentdeck/contracts/core/capability';
import type { ConfigView, CoreConfig, UserRoute } from '@agentdeck/contracts/core/config';

/**
 * Класс способности своей модели (этап 18, §5): человек называет его на экране маршрутов, ядро
 * читает из настройки — поставщик класса модели своего сервера не знает. Две записи: модель
 * `local:own` — `routes.localOwn.models[].capability`, сервер человека `local:user:<id>` —
 * `routes.localUser[].capabilities[модель]`. Остальные разделы и поля записей не трогаются; нет
 * класса (`null`) снимает запись.
 */

export const OWN_ROUTE = 'local:own';
export const USER_ROUTE_PREFIX = 'local:user:';

export interface ClassEdit {
  doc: CoreConfig;
  baseDigest: string;
}

/**
 * Модель есть на сервере человека: список записан в настройке — она в нём; списка нет, его читает
 * ядро с `/v1/models`, и экран предлагает класс только моделям, которые ядро вернуло. Класс,
 * уже записанный для модели, выпавшей из списка, остаётся правимым: иначе устаревшую запись
 * нельзя снять с экрана (F-382).
 */
const hasModel = (u: UserRoute, modelId: string): boolean =>
  u.models === undefined ||
  u.models.includes(modelId) ||
  Object.hasOwn(u.capabilities ?? {}, modelId);

/** Правится ли класс этой модели с экрана: она записана в настройке под этим маршрутом. */
export function classEditable(
  view: ConfigView | undefined,
  routeId: string,
  modelId: string,
): boolean {
  if (!view) return false;
  const routes = view.doc.routes;
  if (routeId === OWN_ROUTE) return !!routes?.localOwn?.models.some((m) => m.id === modelId);
  if (routeId.startsWith(USER_ROUTE_PREFIX)) {
    const id = routeId.slice(USER_ROUTE_PREFIX.length);
    // Сервер записан и сама модель на нём названа: класс для неизвестной модели не пишется.
    return !!routes?.localUser?.some((u) => u.id === id && hasModel(u, modelId));
  }
  return false;
}

/** Записанный класс модели (то, что хранит настройка), а не разрешённый ядром. */
export function writtenClassOf(
  view: ConfigView | undefined,
  routeId: string,
  modelId: string,
): CapabilityClass | null {
  const routes = view?.doc.routes;
  if (routeId === OWN_ROUTE)
    return routes?.localOwn?.models.find((m) => m.id === modelId)?.capability ?? null;
  if (routeId.startsWith(USER_ROUTE_PREFIX)) {
    const id = routeId.slice(USER_ROUTE_PREFIX.length);
    const caps = routes?.localUser?.find((u) => u.id === id)?.capabilities;
    return caps && Object.hasOwn(caps, modelId) ? (caps[modelId] ?? null) : null;
  }
  return null;
}

/** Документ настройки с новым классом модели; `null` — править нечего (модели в настройке нет). */
export function withModelClass(
  view: ConfigView,
  routeId: string,
  modelId: string,
  cls: CapabilityClass | null,
): ClassEdit | null {
  if (!classEditable(view, routeId, modelId)) return null;
  const routes = view.doc.routes ?? {};
  if (routeId === OWN_ROUTE && routes.localOwn) {
    const models = routes.localOwn.models.map((m) => {
      if (m.id !== modelId) return m;
      const { capability: _drop, ...rest } = m;
      return cls === null ? rest : { ...rest, capability: cls };
    });
    const doc: CoreConfig = {
      ...view.doc,
      routes: { ...routes, localOwn: { ...routes.localOwn, models } },
    };
    return { doc, baseDigest: view.digest };
  }
  const id = routeId.slice(USER_ROUTE_PREFIX.length);
  const localUser = (routes.localUser ?? []).map((u) => {
    if (u.id !== id) return u;
    const { [modelId]: _drop, ...rest } = u.capabilities ?? {};
    const capabilities = cls === null ? rest : { ...rest, [modelId]: cls };
    const { capabilities: _old, ...without } = u;
    return Object.keys(capabilities).length > 0 ? { ...without, capabilities } : without;
  });
  const doc: CoreConfig = { ...view.doc, routes: { ...routes, localUser } };
  return { doc, baseDigest: view.digest };
}
