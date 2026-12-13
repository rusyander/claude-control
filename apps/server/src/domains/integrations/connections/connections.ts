import type {
  ForgeKind,
  ForgeSettings,
  IntegrationConnection,
  IntegrationsSettings,
} from '@agentdeck/contracts';
import {
  CONNECTION_KINDS,
  CONNECTIONS_EXTRA_MAX,
  connectionsOf,
  hostOfUrl,
  resolveConnection,
  sameHost,
  type Connection,
  type ConnectionKind,
  type ConnectionRef,
  type ConnectionUsable,
} from '@agentdeck/contracts/integration-connections';
import { integrationKeyId } from '@agentdeck/keys/integration-keys';
import type { AppStore } from '../../../lib/app-store/app-store.ts';
import {
  clearStoredKey,
  getStoredKey,
  maskKey,
  setStoredKey,
  MAX_KEY_LENGTH,
} from '../../../lib/provider-keys/provider-keys.ts';
import { coded } from '../../../lib/server-text/server-text.ts';
import { gitSync } from '../../project-git/exec/exec.ts';
import { IntegrationError, invalidField } from '../errors.ts';
import { readConnectionHealth } from '../health.ts';
import {
  forgetIntegration,
  INTEGRATION_TITLES,
  readIntegrations,
  writeSettings,
} from '../store/store.ts';

/**
 * Несколько подключений одной системы на сервере (P207, P208): список для экрана, ключ каждого,
 * выбор подключения по ссылке / закреплению / явному id, правка и удаление дополнительных.
 *
 * Адрес, почту и репозиторий читает ТОЛЬКО `contracts/integration-connections` — здесь к нему
 * добавлено то, чего у чистого модуля нет: хранилище ключей, итог проверки, origin проекта. Ключ
 * подключения уходит только на его собственный адрес (P208): доступ строится из `Connection`,
 * выбранного вместе с ключом, а не из «настройки вида».
 */

export const FORGE_CONNECTION_KINDS: readonly ForgeKind[] = ['gitlab', 'github'];

export function isConnectionKind(value: string): value is ConnectionKind {
  return (CONNECTION_KINDS as readonly string[]).includes(value);
}

/** Ключ подключения в общем хранилище: основное — `int:<вид>`, дополнительное — `int:<вид>:<id>`. */
export function connectionTokenId(kind: ConnectionKind, id: string): string {
  return integrationKeyId(kind, id);
}

export function readConnectionToken(
  appDataDir: string,
  connection: Pick<Connection, 'kind' | 'id'>,
): string | undefined {
  return getStoredKey(appDataDir, connectionTokenId(connection.kind, connection.id)) || undefined;
}

/** Годится для автоматического выбора: у подключения сохранён ключ (включённость — у модуля). */
export function withToken(appDataDir: string): ConnectionUsable {
  return (connection) => Boolean(readConnectionToken(appDataDir, connection));
}

/** Как подключение называется в отказе: основное — именем системы, дополнительное — с id. */
export function connectionTitle(connection: Pick<Connection, 'kind' | 'id'>): string {
  const system = INTEGRATION_TITLES[connection.kind];
  return connection.id === connection.kind ? system : `${system} «${connection.id}»`;
}

export function connectionsFor(store: AppStore, kind: ConnectionKind): Connection[] {
  return connectionsOf(readIntegrations(store), kind);
}

/** Выбранное подключение вместе с его ключом — единственная форма, из которой строится доступ. */
export interface ConnectionAccess {
  connection: Connection;
  token: string;
}

function notConnectedError(title: string): IntegrationError {
  return coded(
    new IntegrationError(
      'integration_not_found',
      `${title} не подключена: включите её и сохраните токен в настройках панели.`,
    ),
    'integration-not-connected',
    { title },
  );
}

/**
 * Подключение для чтения или записи с ключом — или честный отказ «не подключена» с именем.
 * Названное и не найденное (явное, закрепление) — отказ с этим id, никакого запасного выбора;
 * выбранное явно, но выключенное или без ключа — тоже отказ, а не соседнее подключение.
 */
export function requireConnection(
  store: AppStore,
  appDataDir: string,
  kind: ConnectionKind,
  ref: ConnectionRef = {},
): ConnectionAccess {
  const pick = resolveConnection(readIntegrations(store), kind, ref, withToken(appDataDir));
  if ('missing' in pick) {
    throw notConnectedError(connectionTitle({ kind, id: ref.explicit || ref.pin || kind }));
  }
  if ('none' in pick) throw notConnectedError(INTEGRATION_TITLES[kind]);
  const token = readConnectionToken(appDataDir, pick.connection);
  if (!pick.connection.enabled || !token) throw notConnectedError(connectionTitle(pick.connection));
  return { connection: pick.connection, token };
}

/** То же без отказа — для «можно ли» и мягких путей (сводка дефектов, покрытие). */
export function findConnection(
  store: AppStore,
  appDataDir: string,
  kind: ConnectionKind,
  ref: ConnectionRef = {},
): ConnectionAccess | undefined {
  try {
    return requireConnection(store, appDataDir, kind, ref);
  } catch {
    return undefined;
  }
}

/** Все подключения глазами экрана (`GET /api/integrations/connections`): маска вместо ключа. */
export function describeConnections(
  store: AppStore,
  appDataDir: string,
  kind?: ConnectionKind,
): IntegrationConnection[] {
  const kinds = kind ? [kind] : CONNECTION_KINDS;
  return kinds.flatMap((k) =>
    connectionsFor(store, k).map((connection) => {
      const token = readConnectionToken(appDataDir, connection) ?? '';
      const health = readConnectionHealth(store, k, connection.id);
      return {
        kind: k,
        id: connection.id,
        label: connection.label,
        host: connection.host,
        primary: connection.primary,
        enabled: connection.enabled,
        hasToken: Boolean(token),
        maskedToken: token ? maskKey(token) : '',
        state: health?.state ?? 'unchecked',
        ...(health?.account ? { account: health.account } : {}),
        ...(health?.checkedAt ? { checkedAt: health.checkedAt } : {}),
      };
    }),
  );
}

/** Поля одного подключения без id — тело `PUT …/connections/:kind/:connId`. */
export type ConnectionFields =
  | {
      label: string;
      enabled: boolean;
      baseUrl: string;
      email: string;
      deployment: '' | 'cloud' | 'server';
    }
  | { label: string; enabled: boolean; baseUrl: string; repo: string };

/**
 * Сохранить подключение. Основное (id = вид) — его поля поверх прежних, `extra` нетронут;
 * дополнительное — заменить запись с этим id или добавить новую (не больше `CONNECTIONS_EXTRA_MAX`).
 * Ключ пишется, только когда его прислали (пустая строка стирает — как у карточки).
 */
export function saveConnection(
  store: AppStore,
  appDataDir: string,
  kind: ConnectionKind,
  id: string,
  fields: ConnectionFields,
  token?: string,
): IntegrationConnection {
  const current = readIntegrations(store)[kind] as IntegrationsSettings[typeof kind] & {
    extra?: Array<{ id: string }>;
  };
  if (id === kind) {
    writeSettings(store, kind, { ...current, ...fields } as IntegrationsSettings[typeof kind]);
  } else {
    const extra = [...(current.extra ?? [])];
    const at = extra.findIndex((row) => row.id === id);
    if (at < 0 && extra.length >= CONNECTIONS_EXTRA_MAX) {
      throw invalidField(
        'id',
        `не больше ${CONNECTIONS_EXTRA_MAX} дополнительных подключений`,
        'request-connections-extra-max',
        { field: 'id', max: CONNECTIONS_EXTRA_MAX },
      );
    }
    const row = { id, ...fields };
    if (at < 0) extra.push(row);
    else extra[at] = row;
    writeSettings(store, kind, { ...current, extra } as IntegrationsSettings[typeof kind]);
  }
  if (token !== undefined) writeConnectionToken(appDataDir, kind, id, token);
  return describeOne(store, appDataDir, kind, id);
}

export function writeConnectionToken(
  appDataDir: string,
  kind: ConnectionKind,
  id: string,
  token: string,
): void {
  if (token.length > MAX_KEY_LENGTH) {
    throw invalidField('token', 'токен длиннее допустимого', 'request-token-too-long', {
      field: 'token',
    });
  }
  setStoredKey(appDataDir, connectionTokenId(kind, id), token);
}

function describeOne(
  store: AppStore,
  appDataDir: string,
  kind: ConnectionKind,
  id: string,
): IntegrationConnection {
  const found = describeConnections(store, appDataDir, kind).find((c) => c.id === id);
  if (!found) throw notConnectedError(connectionTitle({ kind, id }));
  return found;
}

/**
 * Удалить дополнительное подключение: запись, ключ и итог проверки. Основное не удаляется
 * (умолчание 11 плана: «забыть», без повышения дополнительного) — 409.
 */
export function removeConnection(
  store: AppStore,
  appDataDir: string,
  kind: ConnectionKind,
  id: string,
): void {
  if (id === kind) {
    const title = INTEGRATION_TITLES[kind];
    throw coded(
      new IntegrationError(
        'integration_busy',
        `${title}: основное подключение не удаляется — его можно только забыть.`,
      ),
      'integration-primary-not-removable',
      { title },
    );
  }
  const current = readIntegrations(store)[kind] as IntegrationsSettings[typeof kind] & {
    extra?: Array<{ id: string }>;
  };
  const extra = current.extra ?? [];
  if (!extra.some((row) => row.id === id)) throw notConnectedError(connectionTitle({ kind, id }));
  writeSettings(store, kind, {
    ...current,
    extra: extra.filter((row) => row.id !== id),
  } as IntegrationsSettings[typeof kind]);
  clearStoredKey(appDataDir, connectionTokenId(kind, id));
  store.forgetIntegrationHealth(connectionTokenId(kind, id));
}

/** «Забыть» подключение: ключ и итог проверки уходят, подключение гаснет, адрес остаётся. */
export function forgetConnection(
  store: AppStore,
  appDataDir: string,
  kind: ConnectionKind,
  id: string,
): void {
  if (id === kind) {
    forgetIntegration(store, appDataDir, kind);
    return;
  }
  const connection = connectionsFor(store, kind).find((c) => c.id === id);
  if (!connection) throw notConnectedError(connectionTitle({ kind, id }));
  clearStoredKey(appDataDir, connectionTokenId(kind, id));
  store.forgetIntegrationHealth(connectionTokenId(kind, id));
  const fields =
    kind === 'jira' || kind === 'confluence'
      ? {
          label: connection.label,
          enabled: false,
          baseUrl: connection.baseUrl,
          email: connection.email,
          deployment: connection.deployment,
        }
      : {
          label: connection.label,
          enabled: false,
          baseUrl: connection.baseUrl,
          repo: connection.repo,
        };
  saveConnection(store, appDataDir, kind, id, fields);
}

/** Подключённый фордж с ключом — то, чем клиенты форджа панели ходят в API. */
export interface PickedForge {
  kind: ForgeKind;
  /** Id подключения: основное — вид, дополнительное — свой id. */
  connection: string;
  settings: ForgeSettings;
  token: string;
}

function pickedOf(connection: Connection, token: string): PickedForge {
  const kind = connection.kind as ForgeKind;
  return {
    kind,
    connection: connection.id,
    settings: { kind, enabled: true, baseUrl: connection.baseUrl, repo: connection.repo },
    token,
  };
}

/**
 * Какой фордж обслуживает запрос панели среди ВСЕХ подключений GitLab и GitHub (P207). Ссылка
 * (MR, issue) называет хост сама — по нему; без ссылки — хост origin проекта. Своё у панели
 * «совпадения нет» (владелец 10.10.2026): по названию вида в хосте (`gitlab.company.ru`), иначе
 * первое подключённое — при ЧТЕНИИ дефекта отказ хуже попытки с ответом форджа (ядро при
 * публикации не угадывает и уходит в `generic`). Ключ всегда того подключения, что выбрано.
 */
export function pickForge(
  store: AppStore,
  appDataDir: string,
  where: { root?: string; url?: string; pin?: string } = {},
): PickedForge | undefined {
  const usable = withToken(appDataDir);
  const candidates = FORGE_CONNECTION_KINDS.flatMap((kind) =>
    connectionsFor(store, kind).filter((c) => c.enabled && usable(c)),
  );
  const first = candidates[0];
  if (!first) return undefined;
  const take = (c: Connection): PickedForge => pickedOf(c, readConnectionToken(appDataDir, c)!);

  // Порядок P207: хост ссылки → закрепление проекта → origin → запасной выбор. Закреплённое и
  // пропавшее (удалено, выключено, без ключа) — отказ: проект сказал «этот GitLab», и чужой
  // экземпляр с чужим ключом хуже честного «не подключён».
  const byUrl = where.url ? candidates.find((c) => sameHost(where.url!, c)) : undefined;
  if (byUrl) return take(byUrl);
  if (where.pin) {
    const pinned = candidates.find((c) => c.id === where.pin);
    return pinned ? take(pinned) : undefined;
  }
  if (candidates.length === 1) return take(first);

  const address =
    where.url || (where.root ? (gitSync(where.root, ['remote', 'get-url', 'origin']) ?? '') : '');
  const byHost = address ? candidates.find((c) => sameHost(address, c)) : undefined;
  if (byHost) return take(byHost);
  const host = hostOfUrl(address);
  const byName = candidates.find((c) => host.includes(c.kind));
  return take(byName ?? first);
}
