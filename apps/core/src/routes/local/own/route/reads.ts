import { join } from 'node:path';
import type { AbortLike, Route } from '@agentdeck/contracts/core/routes';
import { absent, readFact } from '../../../../lib/facts/read-fact.ts';
import { resolveExecutable } from '../../../../platform/exec-resolve.ts';
import { pathExists } from '../../../../platform/safe-io/files.ts';
import { liveEndpoint } from '../../../endpoint.ts';
import { RouteAborted } from '../../../lease.ts';
import { readLeaseState, serverRef } from '../lease-state.ts';
import { matchRouterId } from '../model-id.ts';
import { attachRouter } from '../server.ts';
import type { OwnContext } from './context.ts';
import { awaitLoading, isGone, onlyLeased, reloadGone } from './reload.ts';

/** Факты маршрута `local:own`: доступность, модели на диске, лимит слота, цена, окно. */
export function createOwnReads(ctx: OwnContext): Route['read'] {
  const { options, held } = ctx;
  return {
    availability: () =>
      readFact('route.availability', () => {
        if (held.size > 0) return { state: 'up' as const };
        // Сервер стартует из свежего каталога аренды `<workRoot>/<leaseId>` (server.ts): относительный
        // путь разрешается оттуда же — от любого ребёнка workRoot, не от cwd ядра.
        const found = resolveExecutable(options.server.command, {
          env: { ...process.env } as Record<string, string>,
          cwd: join(options.workRoot, 'next-lease'),
        });
        return found.ok ? { state: 'startable' as const } : absent();
      }),
    models: () =>
      readFact('route.models', () =>
        options.models
          .filter((model) => pathExists(model.path))
          .map((model) => ({
            id: model.id,
            sizeBytes: model.sizeBytes,
            ...(model.contextTokens === undefined ? {} : { contextTokens: model.contextTokens }),
            ...(model.tools === undefined ? {} : { tools: model.tools }),
          })),
      ),
    limit: () => readFact('route.limit', () => ({ kind: 'slot' as const, slots: 1 })),
    price: () => readFact('route.price', () => ({ unit: 'gpu-time' as const })),
    credential: () =>
      readFact('route.credential', () => ({ kind: 'none' as const, present: true })),
    context: (modelId) =>
      readFact('route.context', () => {
        const tokens = options.models.find((model) => model.id === modelId)?.contextTokens;
        return tokens === undefined ? absent() : tokens;
      }),
  };
}

/** Срок чтения списка маршрутизатора для имени на проводе: тот же порт только что ответил `/health`. */
const WIRE_NAME_TIMEOUT_MS = 3_000;
/** Срок перезагрузки упавшей модели — тот же, что у загрузки при выдаче аренды (`acquire.ts`). */
const LOAD_TIMEOUT_MS = 180_000;

/** Одна перезагрузка на аренду: её исход, её снятие и сколько сеансов её ждут. */
interface SharedReload {
  done: Promise<void>;
  abort: AbortController;
  waiters: number;
}

/**
 * Ждать общую перезагрузку со СВОИМ снятием: снятый сеанс уходит сразу с `RouteAborted`, а
 * перезагрузка идёт дальше для остальных. Ушёл последний ждущий — перезагрузку не ждёт никто:
 * она снимается, и сеанс уходит, когда снятие легло в журнал (сигнал с исходом — до возврата).
 */
async function awaitReload(shared: SharedReload, signal: AbortLike | undefined): Promise<void> {
  if (signal?.aborted) throw new RouteAborted('model reload wait');
  shared.waiters += 1;
  let onAbort: (() => void) | undefined;
  const left = new Promise<'aborted'>((resolve) => {
    onAbort = () => resolve('aborted');
    signal?.addEventListener('abort', onAbort);
  });
  try {
    const first = await Promise.race([shared.done.then(() => 'done' as const), left]);
    if (first === 'done') return;
  } finally {
    shared.waiters -= 1;
    if (onAbort) signal?.removeEventListener('abort', onAbort);
  }
  if (shared.waiters === 0) {
    shared.abort.abort();
    await shared.done.catch(() => undefined);
  }
  throw new RouteAborted('model reload wait');
}

/**
 * Адрес сервера аренды. Перезапущенное ядро спрашивает адрес раньше первой выдачи слота: запись
 * аренды читается здесь же, ссылка сервера в аренде должна совпасть с записью. Адрес — только
 * живому по личности серверу, чей порт отвечает (F-73): ни запись, ни держатель в памяти этого
 * не доказывают — сервер мог умереть, а его номер и порт уйти другому процессу.
 */
export function createOwnEndpoint(ctx: OwnContext): Route['endpoint'] {
  const { options, id, held } = ctx;
  /** Идущая перезагрузка упавшей модели по аренде: второй сеанс ждёт её же. */
  const reloading = new Map<string, SharedReload>();
  return async (lease, record, signal) => {
    const entry = held.get(lease.leaseId);
    let router = entry?.router;
    let dialect = entry?.dialect;
    if (!entry) {
      const state = readLeaseState(join(options.workRoot, lease.leaseId));
      const ref = lease.resources.find((r) => r.kind === 'model-server')?.ref;
      if (
        state?.server &&
        state.routeId === id &&
        ref === serverRef(state.server.identity, state.server.origin)
      ) {
        router = attachRouter(state.server);
        dialect = state.dialect;
      }
    }
    const live = router;
    const got = await liveEndpoint({
      lease,
      server: live
        ? `model server ${serverRef(live.identity, live.origin)}`
        : `own lease ${lease.leaseId}`,
      ...(live && dialect
        ? {
            target: {
              identity: live.identity,
              endpoint: { baseUrl: live.origin, dialect, keyRef: null },
            },
          }
        : {}),
      isAlive: async (identity, question) => {
        const read = await ctx.liveness(identity, question);
        return read.live === 'absent' ? 'dead' : read.live;
      },
      // У маршрутизатора нет пути личности: личность доказывает процесс, проба — что порт жив.
      health: async () =>
        (await live?.client.healthy()) ? 'answers' : { unknown: 'GET /health did not answer' },
      record,
    });
    const asked = lease.model;
    if (!got || !live || asked === null || options.wireName === false) return got;
    // Сеанс задачи говорит с маршрутизатором напрямую: имя человека сборка 11583 не находит
    // (`model-id.ts`), поэтому адрес несёт имя из списка маршрутизатора. Список спрашивается
    // только у доказанно живого сервера; не прочитан или молчит дольше короткого срока — имя
    // запроса, как у фронта (`front.ts`): тогда отказ назовёт сам маршрутизатор, а не догадка ядра.
    const readList = () =>
      live.client.models(options.wireNameTimeoutMs ?? WIRE_NAME_TIMEOUT_MS).catch(() => undefined);
    let list = await readList();
    if (!list) {
      // Список молчит, а перезагрузка этой аренды идёт (маршрутизатор занят загрузкой): адрес —
      // после неё, имя — из списка, прочитанного после; иначе модель ещё `loading` (400 на ходу).
      const inFlight = reloading.get(lease.leaseId);
      if (!inFlight) return got;
      await awaitReload(inFlight, signal);
      list = await readList();
      if (!list) return got;
    }
    const wire =
      matchRouterId(
        list.map((item) => item.id),
        asked,
      ) ?? asked;
    // Тот же список называет модель аренды ушедшей (упала под живым маршрутизатором, P11 13.11):
    // адрес — только после перезагрузки на этой аренде (`reload.ts`). Сеансы одной аренды разом
    // ждут одну перезагрузку, а не шлют вторую.
    const row = list.find((item) => item.id === wire);
    // Идущая перезагрузка ждётся при любом состоянии в списке: пока она идёт, модель там `loading`.
    let shared = reloading.get(lease.leaseId);
    // Модель `loading` без перезагрузки этого ядра (ядро упало посреди неё, или её ждущие ушли все,
    // а маршрутизатор грузит дальше) — ждать `loaded` так же общим ожиданием, без новой загрузки.
    const loading = row?.state === 'loading';
    if (!shared && row && (isGone(row) || loading) && onlyLeased(list, wire)) {
      // Снятый сеанс перезагрузку не начинает: ждать её было бы некому.
      if (signal?.aborted) throw new RouteAborted('model reload wait');
      // Снятие своё у перезагрузки, не у сеанса: её ждут все сеансы аренды (`awaitReload`).
      const abort = new AbortController();
      const input = {
        router: live,
        lease,
        asked,
        row,
        record,
        timeoutMs: options.loadTimeoutMs ?? LOAD_TIMEOUT_MS,
        signal: abort.signal,
      };
      const done = (loading ? awaitLoading(input) : reloadGone(input)).finally(() =>
        reloading.delete(lease.leaseId),
      );
      // Исход читают ждущие; ушли все — отказ никто не ждёт, и необработанным он не становится.
      done.catch(() => undefined);
      shared = { done, abort, waiters: 0 };
      reloading.set(lease.leaseId, shared);
    }
    if (shared) await awaitReload(shared, signal);
    return wire === asked ? got : { ...got, model: wire };
  };
}
