import { PEER_ROAD_HEADER, ROAD_REMOTE } from '@agentdeck/contracts/core/procs';
import type { FastifyRequest } from 'fastify';
import { isRemoteProxy, readProcessName } from '../peer-process/process-facts.ts';

/**
 * Дорога запроса: с этой машины («local») или снаружи («remote»). Удалённая дорога доказывает
 * человека ТОЛЬКО подписью устройства (спека ядра 06 §Authority): ни токен, ни число страницы, ни
 * то, что pid прокси «не из сессии», человека на ней не доказывают.
 *
 * Сегодня дорогу выдаёт имя образа того, кто держит конец соединения прокладки: прокси удалённого
 * доступа (`isRemoteProxy`) — удалённая дорога. Имени мало, чтобы признать КОГО-ТО человеком, но
 * достаточно, чтобы отнять доверие: под чужое имя можно только ужесточить проверку себе. Не удалось
 * узнать, кто на том конце, — дорога «unverified», ядро получает pid 0 и принимает одну подпись.
 *
 * Тот же модуль несёт имя заголовка отметки (`x-agentdeck-peer-road`): его ставит только прокладка
 * панели, клиентский заголовок никуда не пересылается, ядро верит ему только от записанного звена.
 */

/** Заголовок прокладки к ядру: запрос пришёл удалённой дорогой. Значение — `ROAD_REMOTE`. Имена — в контрактах, одни с ядром. */
export { PEER_ROAD_HEADER, ROAD_REMOTE };

/** Имя образа процесса: `null` — процесса нет, `undefined` — ОС не ответила. */
export type ProcessNameOf = (pid: number) => Promise<string | null | undefined>;

/** Как долго узнанное имя образа живёт в памяти: вопрос к ОС стоит ~0,4 с, а команды идут пачкой. */
export const PROCESS_NAME_TTL_MS = 10_000;

/**
 * Чтение имени образа с короткой памятью. Помнится только ответ-имя: «процесса нет» и «ОС молчит»
 * спрашиваются заново. Номер, переданный за срок памяти другому процессу, ошибается безопасно:
 * локальный, принятый за прокси, получает лишь более строгую проверку, а прокси — служба, живущая
 * всё время, и его номер за срок не освобождается.
 */
export function cachedProcessName(
  read: ProcessNameOf,
  now: () => number = Date.now,
  ttlMs: number = PROCESS_NAME_TTL_MS,
): ProcessNameOf {
  const known = new Map<number, { name: string; until: number }>();
  return async (pid) => {
    const at = now();
    const hit = known.get(pid);
    if (hit && hit.until > at) return hit.name;
    known.delete(pid);
    const name = await read(pid);
    if (typeof name === 'string') {
      if (known.size >= 256)
        for (const [key, entry] of known) if (entry.until <= at) known.delete(key);
      known.set(pid, { name, until: at + ttlMs });
    }
    return name;
  };
}

export const osProcessName: ProcessNameOf = cachedProcessName((pid) => readProcessName(pid));

export type Road =
  /** Удалённая дорога: ядру уходит отметка, pid не уходит. */
  | { road: 'remote' }
  /** Этот компьютер: pid звонящего ядру судить по сессиям. */
  | { road: 'local'; pid: number }
  /** Не узнали, кто звонит: ядру уходит pid 0 (подпись устройства или отказ). */
  | { road: 'unverified' };

export interface RoadDeps {
  /** pid звонящего по таблице TCP; 0 — не узнали. */
  requesterPid(request: Pick<FastifyRequest, 'headers' | 'socket'>): Promise<number>;
  nameOf: ProcessNameOf;
}

export async function roadOf(
  request: Pick<FastifyRequest, 'headers' | 'socket'>,
  deps: RoadDeps,
): Promise<Road> {
  const pid = await deps.requesterPid(request);
  if (!Number.isInteger(pid) || pid <= 0) return { road: 'unverified' };
  const name = await deps.nameOf(pid);
  if (typeof name !== 'string') return { road: 'unverified' };
  return isRemoteProxy(name) ? { road: 'remote' } : { road: 'local', pid };
}
