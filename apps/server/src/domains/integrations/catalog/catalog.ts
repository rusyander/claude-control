import type { CatalogItem, CatalogProblemCode, CatalogReply } from '@agentdeck/contracts';
import type { Connection } from '@agentdeck/contracts/integration-connections';
import { isTrackerError, type TrackerErrorCode, type TrackerSend } from '@agentdeck/trackers';
import { sendOver } from '@agentdeck/trackers/client';
import type { TrackerSite } from '@agentdeck/trackers/client.types';
import { harvestLabels, listBoards, listProjectsCapped } from '@agentdeck/trackers/jira-catalog';
import type { AppStore } from '../../../lib/app-store/app-store.ts';
import { toAccess } from '../atlassian/client.ts';
import { requireConnection } from '../connections/connections.ts';
import { IntegrationError } from '../errors.ts';
import { forgeAuthHeaders, toForgeIdentity } from '../forge.ts';
import { sendRequest, type OutboundResponse } from '../http/http.ts';

/**
 * Каталоги подключения (P212): проекты, доски и метки Jira, проекты и метки GitLab — списки, из
 * которых человек выбирает область источника входящих.
 *
 * Свойства раздела:
 * - запрос идёт ТОЛЬКО на хост названного подключения и ТОЛЬКО его ключом (P208): подключение
 *   выбирается явно по id, без запасного выбора, доступ строится из него же;
 * - потолки: проекты Jira — 1000 постранично, доски — 500, метки — из ≤100 недавних задач,
 *   проекты GitLab — 1000; обрезанное честно названо `truncated`;
 * - отказ системы — код (`problem.code`), а не текст чужого ответа: в ответе нет ни тела ответа
 *   системы, ни ключа; 429 несёт `retryAfterMs`;
 * - удачный ответ и 429 живут 60 с в кэше на подключение: экран с поиском по буквам не бьёт по
 *   лимиту чужой системы. Правка или удаление подключения кэш его сбрасывает.
 */

export const CATALOG_TTL_MS = 60_000;
export const GITLAB_PROJECTS_CAP = 1000;
const GITLAB_PAGE = 100;
const GITLAB_LABELS_CAP = 500;

export type JiraCatalog = 'projects' | 'boards' | 'labels';
export type GitlabCatalog = 'projects' | 'labels';

export interface CatalogQuery {
  /** Подстрока поиска без учёта регистра. */
  q?: string | undefined;
  /** Ключи проектов Jira / пути проектов GitLab — область меток. */
  projects?: readonly string[] | undefined;
}

export interface CatalogDeps {
  store: AppStore;
  appDataDir: string;
  now?: () => number;
}

interface Cached {
  at: number;
  reply: CatalogReply;
}

const cache = new Map<string, Cached>();

/** Сбросить кэш подключения (правка адреса, ключа, удаление). */
export function forgetCatalog(appDataDir: string, kind: string, connId: string): void {
  const prefix = `${appDataDir}|${kind}|${connId}|`;
  for (const key of cache.keys()) if (key.startsWith(prefix)) cache.delete(key);
}

async function cached(
  deps: CatalogDeps,
  key: string,
  load: () => Promise<CatalogReply>,
): Promise<CatalogReply> {
  const now = (deps.now ?? Date.now)();
  const hit = cache.get(key);
  if (hit && now - hit.at < CATALOG_TTL_MS) return hit.reply;
  const reply = await load();
  if (!reply.problem || reply.problem.code === 'rate-limited') cache.set(key, { at: now, reply });
  return reply;
}

function keyOf(
  deps: CatalogDeps,
  connection: Connection,
  what: string,
  query: CatalogQuery,
): string {
  const q = (query.q ?? '').trim().toLowerCase();
  const projects = [...(query.projects ?? [])].sort().join(',');
  // Хост в ключе: правка адреса подключения мимо `forgetCatalog` не отдаст список чужого сайта.
  return `${deps.appDataDir}|${connection.kind}|${connection.id}|${connection.host}|${what}|${q}|${projects}`;
}

const TRACKER_PROBLEM: Record<TrackerErrorCode, CatalogProblemCode> = {
  unauthorized: 'unauthorized',
  forbidden: 'forbidden',
  'not-found': 'not-found',
  'rate-limited': 'rate-limited',
  unreachable: 'unreachable',
  'bad-response': 'unreachable',
  'server-error': 'unreachable',
};

function problemOf(code: CatalogProblemCode, retryAfterMs?: number): CatalogReply {
  return {
    items: [],
    truncated: false,
    problem: { code, ...(retryAfterMs === undefined ? {} : { retryAfterMs }) },
  };
}

/** Отказ чтения → код; сеть (`IntegrationError` транспорта) — `unreachable`; прочее — наружу. */
function problemReply(error: unknown, notFound: CatalogProblemCode = 'not-found'): CatalogReply {
  if (isTrackerError(error)) {
    const code = error.code === 'not-found' ? notFound : TRACKER_PROBLEM[error.code];
    return problemOf(code, code === 'rate-limited' ? error.retryAfterMs : undefined);
  }
  if (error instanceof IntegrationError) return problemOf('unreachable');
  throw error;
}

function retryAfterOf(response: OutboundResponse): number | undefined {
  const header = response.headers.get('retry-after');
  if (!header) return undefined;
  const seconds = Number(header);
  if (Number.isFinite(seconds)) return Math.max(0, seconds) * 1000;
  const at = Date.parse(header);
  return Number.isNaN(at) ? undefined : Math.max(0, at - Date.now());
}

function byQuery(items: CatalogItem[], q: string | undefined): CatalogItem[] {
  const needle = (q ?? '').trim().toLowerCase();
  if (!needle) return items;
  return items.filter(
    (item) => item.id.toLowerCase().includes(needle) || item.name.toLowerCase().includes(needle),
  );
}

// ── Jira ────────────────────────────────────────────────────────────────────────────────────

function jiraPort(connection: Connection, token: string): { site: TrackerSite; send: TrackerSend } {
  const access = toAccess(connection, token);
  const send = sendOver(
    async (request) => {
      const response = await sendRequest(request);
      const retryAfterMs = retryAfterOf(response);
      return {
        status: response.status,
        ok: response.ok,
        text: response.text,
        ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
      };
    },
    { deployment: access.deployment, email: access.email, token: access.token },
  );
  return { site: { baseUrl: access.baseUrl, deployment: access.deployment }, send };
}

/**
 * Каталог Jira названного подключения. Подключения нет, оно выключено или без ключа — отказ
 * `integration-not-connected` (маршрут отвечает 404), а не пустой список.
 */
export async function jiraCatalog(
  deps: CatalogDeps,
  connId: string,
  what: JiraCatalog,
  query: CatalogQuery = {},
): Promise<CatalogReply> {
  const { connection, token } = requireConnection(deps.store, deps.appDataDir, 'jira', {
    explicit: connId,
  });
  return cached(deps, keyOf(deps, connection, what, query), async () => {
    const { site, send } = jiraPort(connection, token);
    try {
      if (what === 'projects') {
        const got = await listProjectsCapped(site, send);
        const items = got.items.map((p) => ({ id: p.key, name: p.name }));
        return { items: byQuery(items, query.q), truncated: got.truncated };
      }
      if (what === 'boards') {
        const got = await listBoards(site, send, query.q ? { q: query.q } : {});
        return { items: got.items, truncated: got.truncated };
      }
      const got = await harvestLabels(site, send, {
        ...(query.projects?.length ? { projects: [...query.projects] } : {}),
        ...(query.q ? { q: query.q } : {}),
      });
      return { items: got.items.map((l) => ({ id: l, name: l })), truncated: got.truncated };
    } catch (error) {
      // Нет agile API (Jira без Software, часть своих установок) — «не поддерживается».
      return problemReply(error, what === 'boards' ? 'unsupported' : 'not-found');
    }
  });
}

// ── GitLab ──────────────────────────────────────────────────────────────────────────────────

class ForgeReadError extends Error {
  readonly response: OutboundResponse;
  constructor(response: OutboundResponse) {
    super(`GitLab ${response.status}`);
    this.response = response;
  }
}

function forgeProblem(error: unknown): CatalogReply {
  if (error instanceof ForgeReadError) {
    const status = error.response.status;
    if (status === 401) return problemOf('unauthorized');
    if (status === 403) return problemOf('forbidden');
    if (status === 404) return problemOf('not-found');
    if (status === 429) return problemOf('rate-limited', retryAfterOf(error.response));
    return problemOf('unreachable');
  }
  if (error instanceof IntegrationError || error instanceof SyntaxError)
    return problemOf('unreachable');
  throw error;
}

/** Все страницы списка GitLab до неполной страницы или потолка. */
async function gitlabPages<T>(
  get: (path: string) => Promise<T[]>,
  path: string,
  cap: number,
): Promise<{ items: T[]; truncated: boolean }> {
  const items: T[] = [];
  const glue = path.includes('?') ? '&' : '?';
  for (let page = 1; items.length <= cap; page += 1) {
    const chunk = await get(`${path}${glue}per_page=${GITLAB_PAGE}&page=${page}`);
    items.push(...chunk);
    if (chunk.length < GITLAB_PAGE) break;
  }
  return { items: items.slice(0, cap), truncated: items.length > cap };
}

/**
 * Каталог GitLab названного подключения: проекты, где учётка — участник (`membership=true`,
 * поиск — у GitLab), и метки названных проектов (без проектов — пусто: у GitLab нет списка меток
 * сайта, а метки группы приходят с проектом).
 */
export async function gitlabCatalog(
  deps: CatalogDeps,
  connId: string,
  what: GitlabCatalog,
  query: CatalogQuery = {},
): Promise<CatalogReply> {
  const { connection, token } = requireConnection(deps.store, deps.appDataDir, 'gitlab', {
    explicit: connId,
  });
  return cached(deps, keyOf(deps, connection, what, query), async () => {
    const identity = toForgeIdentity(
      { kind: 'gitlab', enabled: true, baseUrl: connection.baseUrl, repo: '' },
      token,
    );
    const get = async <T>(path: string): Promise<T[]> => {
      const response = await sendRequest({
        url: `${identity.api}${path}`,
        system: 'GitLab',
        headers: { ...forgeAuthHeaders(identity), Accept: 'application/json' },
      });
      if (!response.ok) throw new ForgeReadError(response);
      const parsed: unknown = JSON.parse(response.text);
      return Array.isArray(parsed) ? (parsed as T[]) : [];
    };
    try {
      if (what === 'projects') {
        const q = query.q?.trim();
        const search = q ? `&search=${encodeURIComponent(q)}` : '';
        const got = await gitlabPages(
          get<{ path_with_namespace?: unknown; name?: unknown }>,
          `/projects?membership=true&simple=true&order_by=path&sort=asc${search}`,
          GITLAB_PROJECTS_CAP,
        );
        const items = got.items.flatMap((p) =>
          typeof p.path_with_namespace === 'string'
            ? [{ id: p.path_with_namespace, name: typeof p.name === 'string' ? p.name : '' }]
            : [],
        );
        return { items, truncated: got.truncated };
      }
      const names = new Set<string>();
      let truncated = false;
      for (const path of query.projects ?? []) {
        const got = await gitlabPages(
          get<{ name?: unknown }>,
          `/projects/${encodeURIComponent(path)}/labels`,
          GITLAB_LABELS_CAP,
        );
        truncated ||= got.truncated;
        for (const label of got.items) if (typeof label.name === 'string') names.add(label.name);
      }
      const items = [...names].sort((a, b) => a.localeCompare(b)).map((n) => ({ id: n, name: n }));
      return { items: byQuery(items, query.q), truncated };
    } catch (error) {
      return forgeProblem(error);
    }
  });
}
