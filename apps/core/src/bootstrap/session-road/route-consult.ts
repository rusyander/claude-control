import type { JournalLine } from '@agentdeck/contracts/core/journal';
import type { Route, RouteLease, RouteResource } from '@agentdeck/contracts/core/routes';
import type { LiveTask } from '../../journal/resume.ts';
import { readJournalLines } from '../../journal/read-lines.ts';
import type { RouteRegistry } from '../../routes/registry.ts';
import { journalRecorder } from './recorder.ts';
import { routeRefusal } from './route-refusal.ts';
import type { RefusalKind } from './road.types.ts';

/** Что сеанс получил от маршрута при подготовке: тот же маршрут и аренда, адрес, к которому привязан CLI. */
export interface ConsultEntry {
  task: LiveTask;
  route: Route;
  lease: RouteLease;
  baseUrl: string;
}

export interface ConsultBook {
  remember(sessionId: string, entry: ConsultEntry): void;
  forget(sessionId: string): void;
  /** Сеанс уже в книге (подготовлен этим ядром или восстановлен из журнала). */
  knows(sessionId: string): boolean;
  /**
   * Спросить маршрут сеанса после хода, кончившегося ошибкой маршрута: `route.endpoint` на той же
   * аренде, тем же путём, что при подготовке (своя модель, упавшая под живым маршрутизатором,
   * перезагружается — `model-crashed`, решение `endpoint` в журнал задачи). `null` — маршрут
   * отвечает по тому же адресу, сеанс продолжается. Адрес сдвинулся (сервер поднят заново на
   * другом порту) — отказ: CLI привязан к прежнему адресу, продолжать его нельзя. Сеанса нет в
   * книге (журнал старше адреса в `session.started.lease`, маршрут без адреса) — `null`: просто
   * повтор хода.
   */
  consult(
    sessionId: string,
    signal?: AbortSignal,
  ): Promise<{ reason: string; kind?: Exclude<RefusalKind, 'slot-busy'> } | null>;
}

/**
 * Адрес маршрута так, как его хранит журнал (`session.started.lease.baseUrl`): origin + путь без
 * запроса, якоря и учётных данных — адрес профиля с токеном в запросе не ложится в журнал как есть
 * (ревью 1i, ⚪B). Им же сравниваются адреса при спросе: восстановленный из журнала и живой.
 * Адрес не http(s) или не разбираемый — заглушка `NON_HTTP_ADDRESS`: `new URL` принимает «user:»
 * и «localhost:» за схему, и тогда origin «null», а путь держит всё, что стоит до `@`, с паролем
 * (ревью 1j, ⚪G). CLI к такому адресу не привязывается, поэтому два таких адреса при спросе
 * считаются одним — сеанс продолжается, как при маршруте без адреса.
 */
export function journaledAddress(baseUrl: string): string {
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    return NON_HTTP_ADDRESS;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return NON_HTTP_ADDRESS;
  return url.origin + url.pathname.replace(/\/+$/, '');
}

/** Что журнал хранит вместо адреса не http(s): ни схемы, ни хоста, ни учётных данных. */
export const NON_HTTP_ADDRESS = '[non-http address]';

/**
 * Запись книги для сеанса, прикреплённого после перезапуска ядра: аренда и адрес — из его
 * `session.started` (ресурсы — `resource.created` ядра), маршрут — из реестра. Новое ядро иначе
 * не знало бы адреса, и спрос маршрута после хода с ошибкой не мог бы ни перезагрузить упавшую
 * модель, ни увидеть сдвинутый адрес (ревью 1h, R1). Адрес лежит в строке сеанса, а не отдельным
 * сигналом: лента не получает лишней строки на каждый сеанс (ревью 1i, 🔴1). Чего-то нет —
 * `undefined`: прежний путь, повтор хода.
 */
export function restoreConsult(
  task: LiveTask,
  sessionId: string,
  routes: Pick<RouteRegistry, 'get'>,
): ConsultEntry | undefined {
  const lines = readJournalLines(task.dir, task.taskId).lines as JournalLine[];
  const created = new Map<string, RouteResource>();
  let started: JournalLine<'session.started'>['data'] | undefined;
  for (const line of lines) {
    if (line.kind === 'resource.created') {
      const d = (line as JournalLine<'resource.created'>).data;
      if (d.owner === 'core')
        created.set(d.rid, { rid: d.rid, kind: d.kind, ref: d.ref, release: d.release });
      continue;
    }
    if (line.kind === 'session.started') {
      const d = (line as JournalLine<'session.started'>).data;
      if (d.sessionId === sessionId) started = d;
    }
  }
  const baseUrl = started?.lease?.baseUrl;
  if (!started?.lease || !baseUrl) return undefined;
  const route = routes.get(started.route.id);
  if (!route) return undefined;
  const resources = started.lease.rids.map((rid) => created.get(rid));
  if (resources.some((r) => r === undefined)) return undefined;
  return {
    task,
    route,
    lease: {
      leaseId: started.lease.leaseId,
      routeId: started.route.id,
      model: started.modelAsked,
      resources: resources as RouteResource[],
    },
    baseUrl,
  };
}

export function createConsultBook(): ConsultBook {
  const book = new Map<string, ConsultEntry>();
  return {
    remember: (sessionId, entry) => void book.set(sessionId, entry),
    forget: (sessionId) => void book.delete(sessionId),
    knows: (sessionId) => book.has(sessionId),
    async consult(sessionId, signal) {
      const held = book.get(sessionId);
      if (!held) return null;
      const { route, lease, baseUrl } = held;
      try {
        const got = await route.endpoint(lease, journalRecorder(held.task), signal);
        if (!got)
          return { reason: `route ${route.id} gave no live endpoint`, kind: 'route-unavailable' };
        // Сравнение и текст — в виде журнала: запись, восстановленная из `session.started`, иного
        // не знает, а отказ ложится в журнал (запрос с токеном туда не идёт).
        const was = journaledAddress(baseUrl);
        const now = journaledAddress(got.baseUrl);
        if (now !== was) {
          return {
            reason: `route ${route.id} moved its endpoint (${was} → ${now}); the session is bound to the old one`,
            kind: 'route-unavailable',
          };
        }
        return null;
      } catch (error) {
        const refused = routeRefusal(error);
        // `slot-busy` — отказ аренды делегата; ход уже идущего сеанса его не знает.
        if (refused)
          return {
            reason: refused.reason,
            ...(refused.kind && refused.kind !== 'slot-busy' ? { kind: refused.kind } : {}),
          };
        return { reason: `route ${route.id} consult failed: ${String(error)}` };
      }
    },
  };
}
