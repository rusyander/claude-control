import { RouteAborted, RouteRefused } from '../../routes/lease.ts';
import type { RefusalKind } from './road.types.ts';

/**
 * Брошенный маршрутом отказ (`acquire`, `endpoint`) — отказ подготовки сеанса с причиной и кодом.
 * `route_unavailable` — среда (модель упала и не загрузилась, памяти мало): исполнитель кончает
 * шаг `no-route`, а не «без исхода»; снятие — `aborted`: шаг не судится вовсе. Прочие броски —
 * не отказ маршрута (`null`), их судит вызывающий.
 */
export function routeRefusal(error: unknown): { reason: string; kind?: RefusalKind } | null {
  if (error instanceof RouteAborted)
    return { reason: `aborted: ${error.message}`, kind: 'aborted' };
  if (!(error instanceof RouteRefused)) return null;
  if (error.code === 'route_unavailable')
    return { reason: error.message, kind: 'route-unavailable' };
  // Место карты занято, а сеанс делегата не ждёт (F-118): не сбой среды и не обычный отказ — шаг
  // идёт на D, повтор судится заново и видит занятое место (`busySlots`).
  if (error.code === 'local_slot_busy') return { reason: error.message, kind: 'slot-busy' };
  return { reason: error.message };
}
