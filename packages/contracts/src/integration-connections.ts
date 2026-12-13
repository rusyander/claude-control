/**
 * Подключения внешних систем — ОДИН читатель на панель, ядро и телефон (P207, D30).
 *
 * Хранение (`app-settings.ts`): `integrations.<вид>` — основное подключение (id = вид), его
 * `extra[]` — дополнительные. Здесь — единственное место, где читаются адрес, почта и репозиторий
 * сайта: сервер, ядро (сырой `state.json`) и телефон зовут эти функции, а не лезут в объект вида
 * (сторож `integration-connections.test.ts`). Порядок выбора подключения один на всех:
 *
 *   явное (параметр, источник) ⇒ хост прочитанного адреса ⇒ закрепление проекта ⇒ хост origin
 *   (форж) ⇒ первое подключённое; одинаковый хост у двух — первое по порядку.
 *
 * Названное и не найденное (явное или закрепление) — отказ `missing`, никогда не запасной выбор:
 * запись в чужой экземпляр хуже честного «подключения нет».
 *
 * Модуль самодостаточен — ни одного импорта: его берут сервер под `--experimental-strip-types` и
 * Metro телефона (`VALUE_MODULES`), а за импортом в бандл уехал бы zod. Испорченные данные — пустой
 * список, а не исключение.
 */

export const CONNECTION_KINDS = ['jira', 'confluence', 'gitlab', 'github'] as const;
export type ConnectionKind = (typeof CONNECTION_KINDS)[number];

export const CONNECTION_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,62}$/;
export const CONNECTIONS_EXTRA_MAX = 10;

/** Облако форжа, когда адрес пуст (как `FORGE_CLOUD` в `core/forge.ts`; модуль без импортов). */
const FORGE_CLOUD: Readonly<Record<'gitlab' | 'github', string>> = {
  gitlab: 'https://gitlab.com',
  github: 'https://github.com',
};

export interface Connection {
  kind: ConnectionKind;
  id: string;
  /** Подпись человека; пусто — экран показывает хост. */
  label: string;
  primary: boolean;
  enabled: boolean;
  /** Как записано (у форжа пусто = облако). */
  baseUrl: string;
  /** Корень сайта без хвостового `/`; у форжа с пустым адресом — облако вида. */
  siteUrl: string;
  /** `URL.host` корня в нижнем регистре, порт сохранён; не разобрать — пусто. */
  host: string;
  email: string;
  deployment: '' | 'cloud' | 'server';
  repo: string;
}

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const text = (v: unknown): string => (typeof v === 'string' ? v : '');

// Пакет без DOM-типов; рантайм (Node, Hermes) URL даёт — как в `core/review-link.ts`.
declare const URL: new (input: string) => { host: string };

function isWeb(url: string): boolean {
  return /^https?:\/\//i.test(url.trim());
}

/**
 * Хост адреса для сверки подключений: у `http(s)` — `URL.host` (порт сохранён: два экземпляра на
 * одном имени и разных портах — разные подключения); у `ssh://`/`git@host:path` — имя без порта
 * (порт там — порт ssh, а не сайта). Пусто — не разобрать.
 */
export function hostOfUrl(url: string | undefined): string {
  const raw = url?.trim() ?? '';
  if (!raw) return '';
  if (isWeb(raw)) {
    try {
      return new URL(raw).host.toLowerCase();
    } catch {
      return '';
    }
  }
  const scheme = raw.match(/^[a-z+]+:\/\/(?:[^@/]+@)?([^/:]+)/i);
  if (scheme?.[1]) return scheme[1].toLowerCase();
  const scp = raw.match(/^[^@\s/]+@([^:/]+):/);
  return scp?.[1]?.toLowerCase() ?? '';
}

/** Имя хоста без порта — для адресов, где порт не о сайте (ssh). */
function hostnameOf(host: string): string {
  return host.replace(/:\d+$/, '');
}

/** Хост адреса совпадает с хостом подключения (у ssh-адреса — по имени без порта). */
export function sameHost(url: string, connection: Pick<Connection, 'host'>): boolean {
  const host = hostOfUrl(url);
  if (!host || !connection.host) return false;
  if (isWeb(url)) return host === connection.host;
  return hostnameOf(host) === hostnameOf(connection.host);
}

function siteUrlOf(kind: ConnectionKind, baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, '');
  if (trimmed) return trimmed;
  return kind === 'gitlab' || kind === 'github' ? FORGE_CLOUD[kind] : '';
}

function connectionOf(
  kind: ConnectionKind,
  raw: Record<string, unknown>,
  id: string,
  primary: boolean,
): Connection {
  const baseUrl = text(raw.baseUrl);
  const siteUrl = siteUrlOf(kind, baseUrl);
  const deployment =
    raw.deployment === 'cloud' || raw.deployment === 'server' ? raw.deployment : '';
  return {
    kind,
    id,
    label: text(raw.label),
    primary,
    enabled: raw.enabled === true,
    baseUrl,
    siteUrl,
    host: hostOfUrl(siteUrl),
    email: text(raw.email),
    deployment,
    repo: text(raw.repo),
  };
}

/**
 * Все подключения вида: основное первым, потом `extra` по порядку. Запись `extra` с плохим id, с
 * id = вид или повтором — пропущена (её не выбрать по ссылке, а угадывать нельзя); не объект —
 * пустой список.
 */
export function connectionsOf(integrations: unknown, kind: ConnectionKind): Connection[] {
  if (!isObj(integrations)) return [];
  const site = integrations[kind];
  if (!isObj(site)) return [];
  const out = [connectionOf(kind, site, kind, true)];
  const seen = new Set<string>([kind]);
  const extra = Array.isArray(site.extra) ? site.extra : [];
  for (const raw of extra.slice(0, CONNECTIONS_EXTRA_MAX)) {
    if (!isObj(raw)) continue;
    const id = text(raw.id);
    if (!CONNECTION_ID_PATTERN.test(id) || seen.has(id)) continue;
    seen.add(id);
    out.push(connectionOf(kind, raw, id, false));
  }
  return out;
}

export function connectionById(
  integrations: unknown,
  kind: ConnectionKind,
  id: string,
): Connection | undefined {
  return connectionsOf(integrations, kind).find((c) => c.id === id);
}

/** Подключение годится для автоматического выбора: включено и (если сказано) с ключом. */
export type ConnectionUsable = (connection: Connection) => boolean;

const usableBy =
  (usable: ConnectionUsable | undefined) =>
  (c: Connection): boolean =>
    c.enabled && (usable ? usable(c) : true);

/** Первое подключённое (включено и годно) — запасной выбор, когда ни ссылки, ни закрепления. */
export function defaultConnection(
  integrations: unknown,
  kind: ConnectionKind,
  usable?: ConnectionUsable,
): Connection | undefined {
  return connectionsOf(integrations, kind).find(usableBy(usable));
}

/** Подключение, чей хост совпал с адресом; два на одном хосте — первое по порядку. */
export function connectionForUrl(
  integrations: unknown,
  kind: ConnectionKind,
  url: string,
  usable?: ConnectionUsable,
): Connection | undefined {
  const ok = usableBy(usable);
  return connectionsOf(integrations, kind).find((c) => ok(c) && sameHost(url, c));
}

export interface ConnectionRef {
  /** Названо явно: параметр запроса, поле источника входящих. */
  explicit?: string | undefined;
  /** Адрес, который читается (тикет, MR, дефект). */
  url?: string | undefined;
  /** Закрепление проекта (`IntegrationLink.*Connection`). */
  pin?: string | undefined;
  /** Адрес origin проекта (форж). */
  origin?: string | undefined;
}

export type ConnectionPick =
  | { connection: Connection; by: 'explicit' | 'url' | 'pin' | 'origin' | 'default' }
  | { missing: string }
  | { none: true };

/**
 * Какое подключение обслуживает чтение или запись — порядок модуля (см. шапку). Названное и не
 * найденное — `missing`, никакого запасного выбора; не нашлось ничего — `none`.
 */
export function resolveConnection(
  integrations: unknown,
  kind: ConnectionKind,
  ref: ConnectionRef,
  usable?: ConnectionUsable,
): ConnectionPick {
  const all = connectionsOf(integrations, kind);
  const named = (id: string, by: 'explicit' | 'pin'): ConnectionPick => {
    const found = all.find((c) => c.id === id);
    return found ? { connection: found, by } : { missing: `${kind} connection ${id} not found` };
  };
  if (ref.explicit) return named(ref.explicit, 'explicit');
  if (ref.url) {
    const byUrl = connectionForUrl(integrations, kind, ref.url, usable);
    if (byUrl) return { connection: byUrl, by: 'url' };
  }
  if (ref.pin) return named(ref.pin, 'pin');
  if (ref.origin) {
    const byOrigin = connectionForUrl(integrations, kind, ref.origin, usable);
    if (byOrigin) return { connection: byOrigin, by: 'origin' };
  }
  const first = defaultConnection(integrations, kind, usable);
  return first ? { connection: first, by: 'default' } : { none: true };
}

/**
 * Id нового подключения из подписи: латиница и цифры, прочее — `-`, не длиннее 50; занятый или
 * равный виду — с хвостом `-2`, `-3`… Пусто (подпись кириллицей) — `<вид>-2`.
 */
export function connectionIdFrom(
  label: string,
  kind: ConnectionKind,
  taken: readonly string[],
): string {
  const base =
    label
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 50)
      .replace(/-+$/, '') || kind;
  const busy = new Set([kind, ...taken]);
  if (!busy.has(base)) return base;
  for (let n = 2; ; n += 1) {
    const id = `${base}-${n}`;
    if (!busy.has(id)) return id;
  }
}
