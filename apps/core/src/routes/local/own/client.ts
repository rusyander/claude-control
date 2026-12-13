import type { AbortLike } from '@agentdeck/contracts/core/routes';
import { sleep } from '../../../platform/os-kind.ts';
import { RouteAborted } from '../../lease.ts';
import { matchRouterId } from './model-id.ts';

/**
 * HTTP к своему llama-server в режиме маршрутизатора (`--models-preset`, сборка 11193, замер
 * 28.10): `GET /models` → `{ data: [{ id, status: { value: 'unloaded' | 'loading' | 'loaded',
 * failed?, exit_code? } }] }`, `POST /models/load|unload { model }` → `{ success: true }`.
 * Загрузка и выгрузка асинхронны — исход читается опросом списка, а не ответом на POST.
 */

/**
 * `unknown` — строка без `status` (сервер одной модели, шлюз): состояние не названо, и «ушла» из
 * него не следует — перезагрузка судит только названное `unloaded`/`failed` (`route/reload.ts`).
 */
export type RouterModelState = 'loaded' | 'loading' | 'unloaded' | 'failed' | 'unknown';

export interface RouterModel {
  id: string;
  state: RouterModelState;
  /** Код выхода раннера, если загрузка упала. */
  exitCode?: number;
}

export interface RouterClientOptions {
  fetchImpl?: typeof fetch;
  requestTimeoutMs?: number;
  pollMs?: number;
}

/** Выгрузка: список после неё и почему он доказывает, что моделей нет. */
export interface UnloadOutcome {
  models: RouterModel[];
  /**
   * Маршрутизатор ответил 400 «model is not running» (сборка 11583: модель упала или не
   * грузилась), а список прочитан после и ни одной модели `loaded`/`loading` не называет.
   */
  notRunning: boolean;
}

/** Отказ маршрутизатора по HTTP: код и тело — по ним судят, а не по тексту сообщения. */
export class RouterHttpError extends Error {
  readonly status: number;
  readonly body: string;
  constructor(path: string, status: number, body: string) {
    super(`router ${path}: HTTP ${status} ${body.slice(0, 200)}`);
    this.name = 'RouterHttpError';
    this.status = status;
    this.body = body;
  }
}

/** Текст отказа из тела 11583 (`{"error":{"message"}}`) или плоского (`{"message"}`). */
function refusalMessage(body: string): string | undefined {
  try {
    const parsed = JSON.parse(body) as { message?: unknown; error?: { message?: unknown } };
    const message = parsed?.error?.message ?? parsed?.message;
    return typeof message === 'string' ? message : undefined;
  } catch {
    return undefined;
  }
}

/** Ни одна модель не держит память: не `loaded` и не `loading`. */
const noneHeld = (list: RouterModel[]): boolean =>
  list.every((item) => item.state !== 'loaded' && item.state !== 'loading');

/** Исход `awaitLoaded`: модель загружена — или её загрузку сняли (строка и список того опроса). */
export type AwaitedLoad =
  | { state: 'loaded' }
  | { state: 'unloaded'; row: RouterModel; list: RouterModel[] };

export interface RouterClient {
  healthy(): Promise<boolean>;
  /** `timeoutMs` — свой срок чтения списка (короче общего), иначе срок клиента. */
  models(timeoutMs?: number): Promise<RouterModel[]>;
  /**
   * Имя модели в списке маршрутизатора (`model-id.ts`); совпадения нет — имя как есть.
   * `timeoutMs` — свой срок чтения списка (короче общего), иначе срок клиента.
   */
  routerId(model: string, timeoutMs?: number): Promise<string>;
  /**
   * Загрузить и дождаться `loaded`; упала, снята (`loading` → `unloaded` без `failed`) или срок
   * вышел — исключение с причиной.
   */
  /** Снятая задача (`signal`) прерывает ожидание на ближайшем опросе — `RouteAborted` (F-65). */
  load(model: string, timeoutMs: number, signal?: AbortLike): Promise<void>;
  /**
   * Дождаться `loaded` уже идущей загрузки, не прося новой (`load` без `/models/load`): упала
   * или срок вышел — исключение с причиной, снятие — `RouteAborted` на ближайшем опросе.
   * Загрузку сняли (`loading` → `unloaded` без `failed`) — ожидание кончается сразу строкой и
   * списком того опроса: дальше решает вызывающий (перезагрузка), а не срок загрузки до 180 с.
   */
  awaitLoaded(model: string, timeoutMs: number, signal?: AbortLike): Promise<AwaitedLoad>;
  /**
   * Выгрузить и дождаться, что ни одна модель не `loaded`/`loading`. Отказ 400 «model is not
   * running» — выгружать нечего: доказывается списком, прочитанным после; любой другой отказ —
   * исключение (выгрузка не доказана).
   */
  unload(model: string, timeoutMs: number): Promise<UnloadOutcome>;
}

function parseModels(body: unknown): RouterModel[] {
  const data = (body as { data?: unknown } | null)?.data;
  if (!Array.isArray(data)) throw new Error('router /models: no data array');
  return data.map((row: unknown) => {
    const item = row as {
      id?: unknown;
      status?: { value?: unknown; failed?: unknown; exit_code?: unknown };
    };
    if (typeof item.id !== 'string') throw new Error('router /models: row without id');
    const value = item.status?.value;
    const failed = item.status?.failed === true;
    const exit = item.status?.exit_code;
    let state: RouterModelState = item.status === undefined ? 'unknown' : 'unloaded';
    if (value === 'loaded' || value === 'loading') state = value;
    if (failed) state = 'failed';
    return { id: item.id, state, ...(typeof exit === 'number' ? { exitCode: exit } : {}) };
  });
}

export function createRouterClient(
  origin: string,
  options: RouterClientOptions = {},
): RouterClient {
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeout = options.requestTimeoutMs ?? 10_000;
  const pollMs = options.pollMs ?? 250;

  const call = async (path: string, body?: unknown, ms = timeout): Promise<unknown> => {
    const response = await fetchImpl(`${origin}${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      ...(body === undefined
        ? {}
        : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(ms),
    });
    const text = await response.text();
    if (!response.ok) throw new RouterHttpError(path, response.status, text);
    return text ? JSON.parse(text) : {};
  };

  const models = async (ms?: number): Promise<RouterModel[]> =>
    parseModels(await call('/models', undefined, ms));
  /** Имя модели у маршрутизатора: секцию пресета он мог переименовать (`model-id.ts`). */
  const routerId = async (model: string, ms?: number): Promise<string> => {
    const ids = (await models(ms)).map((item) => item.id);
    return matchRouterId(ids, model) ?? model;
  };

  const until = async (
    what: string,
    timeoutMs: number,
    done: (list: RouterModel[]) => boolean | Error,
    signal?: AbortLike,
  ): Promise<RouterModel[]> => {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if (signal?.aborted) throw new RouteAborted(`model load (wait for ${what})`);
      const list = await models();
      const verdict = done(list);
      if (verdict instanceof Error) throw verdict;
      if (verdict) return list;
      if (Date.now() >= deadline) throw new Error(`router: ${what} not reached in ${timeoutMs} ms`);
      await sleep(pollMs);
    }
  };

  /**
   * Модель `id` у маршрутизатора `loaded`; упала или пропала из списка — исключение.
   * `await` — ждать чужую, уже идущую загрузку: `unloaded` кончает ожидание сразу (её сняли),
   * дальше решает вызывающий. `load` — своя загрузка: сразу после `/models/load` строка ещё может
   * стоять `unloaded` (список меняется не сразу) — это ждётся; `unloaded` ПОСЛЕ увиденного
   * `loading` без `failed` — загрузку сняли (выгрузка, падение сервера при загрузке): исключение с
   * причиной сразу, а не срок загрузки до 180 с. Снятие между двумя опросами, не увиденное как
   * `loading`, по-прежнему ждёт срок — от строки его не отличить.
   */
  const loaded = (
    id: string,
    timeoutMs: number,
    signal: AbortLike | undefined,
    mode: 'load' | 'await',
  ): Promise<RouterModel[]> => {
    let sawLoading = false;
    return until(
      `${id} loaded`,
      timeoutMs,
      (list) => {
        const row = list.find((item) => item.id === id);
        if (!row) return new Error(`router does not list ${id}`);
        if (row.state === 'failed')
          return new Error(`router failed to load ${id} (exit ${row.exitCode ?? '?'})`);
        if (row.state === 'loading') sawLoading = true;
        if (row.state === 'unloaded') {
          if (mode === 'await') return true;
          if (sawLoading)
            return new Error(`router dropped the load of ${id} (loading → unloaded, not failed)`);
        }
        return row.state === 'loaded';
      },
      signal,
    );
  };

  return {
    healthy: async () => {
      try {
        await call('/health');
        return true;
      } catch {
        return false;
      }
    },
    models,
    routerId,
    load: async (model, timeoutMs, signal) => {
      if (signal?.aborted) throw new RouteAborted('model load');
      const id = await routerId(model);
      await call('/models/load', { model: id });
      await loaded(id, timeoutMs, signal, 'load');
    },
    awaitLoaded: async (model, timeoutMs, signal) => {
      if (signal?.aborted) throw new RouteAborted('model load');
      const id = await routerId(model);
      const list = await loaded(id, timeoutMs, signal, 'await');
      const row = list.find((item) => item.id === id);
      return row?.state === 'unloaded' ? { state: 'unloaded', row, list } : { state: 'loaded' };
    },
    unload: async (model, timeoutMs) => {
      const id = await routerId(model);
      try {
        await call('/models/unload', { model: id });
      } catch (error) {
        // Модель упала под живым маршрутизатором (прогон P11 13.11): 11583 отвечает 400 «model is
        // not running». Слова маршрутизатора — не доказательство: доказывает список после них.
        const notRunning =
          error instanceof RouterHttpError &&
          error.status === 400 &&
          refusalMessage(error.body) === 'model is not running';
        if (!notRunning) throw error;
        const list = await models();
        if (!noneHeld(list))
          throw new Error(`${error.message}; yet /models lists a loaded or loading model`, {
            cause: error,
          });
        return { models: list, notRunning: true };
      }
      return { models: await until('no loaded model', timeoutMs, noneHeld), notRunning: false };
    },
  };
}
