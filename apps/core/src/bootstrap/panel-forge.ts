import {
  FORGE_CLOUD,
  hostOf,
  selectForge,
  type ForgePort,
  type ForgeProject,
} from '@agentdeck/contracts/core/forge';
import type { Connection } from '@agentdeck/contracts/integration-connections';
import { createForgePort } from '../adapters/forge/index.ts';
import type { NetFetch } from '../platform/net/net.types.ts';
import { connectionCredential, panelConnections } from './panel-integrations.ts';
import { panelAppDataDir } from './panel-profiles.ts';

/**
 * Форж проекта по настройкам панели — ТОЛЬКО чтение (05 §Push and MR, решение стадии 6): сайты
 * GitLab и GitHub лежат в открытом `state.json` панели (`settings.integrations`), значение
 * доступа — в её зашифрованном хранилище под именем `int:<вид>` (у дополнительного подключения —
 * `int:<вид>:<id>`, P207; `@agentdeck/keys`). Ядро в
 * каталог панели не пишет; значение доступа живёт только в памяти ядра (замыкание порта, память
 * чтения ключа до смены хранилища — `connectionCredential`) и в заголовке запроса — наружу
 * (журнал, procs.json, след) уходит лишь вид учётки (`credential`).
 */

export type ForgeCredential = 'stored' | 'missing' | 'unreadable' | 'not-needed';

export interface PanelForge {
  /** Подключения GitLab, потом GitHub; у каждого вида основное первым (P207). */
  connections: Connection[];
  /** Записи, которые не прочитались: названы, а не пропали молча. */
  problems: string[];
}

export interface RemoteForge {
  project: ForgeProject;
  port: ForgePort;
  credential: ForgeCredential;
}

export interface PanelForgeDeps {
  /** Каталог данных панели; не задан — `panelAppDataDir()` (явная переменная или порядок панели). */
  appData?: string | undefined;
  fetch?: NetFetch;
  caCertPath?: string;
  timeoutMs?: number;
}

/** Подключения форжей из `<appData>/state.json`; нет каталога или файла — пусто (форж «другой»). */
export function readPanelForge(appData: string | null | undefined): PanelForge {
  return panelConnections(appData, ['gitlab', 'github']);
}

/**
 * Ключ подключения форжа — только его собственный (P208); нет ключа — `missing` без причины (порт
 * сам скажет «без доступа»), непрочитанное хранилище — причина с кодом.
 */
export function forgeCredentialOf(
  appData: string | null | undefined,
  connection: Pick<Connection, 'kind' | 'id'>,
): { token: string | null; credential: ForgeCredential; problem?: string } {
  if (!appData) return { token: null, credential: 'missing' };
  const got = connectionCredential(appData, connection);
  return got.credential === 'missing' ? { token: null, credential: 'missing' } : got;
}

/**
 * Порт форжа для адреса remote: вид и подключение — по хосту (`selectForge`), доступ — ключ ЭТОГО
 * подключения из хранилища панели.
 */
export function forgeForRemote(url: string, deps: PanelForgeDeps = {}): RemoteForge {
  const appData = 'appData' in deps ? deps.appData : panelAppDataDir();
  const project = selectForge(url, readPanelForge(appData).connections);
  if (project.kind === 'generic')
    return { project, port: createForgePort({ project, token: null }), credential: 'not-needed' };
  const cred = forgeCredentialOf(appData, {
    kind: project.kind,
    id: project.connection ?? project.kind,
  });
  const port = createForgePort({
    project,
    token: cred.token,
    ...(cred.problem ? { tokenProblem: cred.problem } : {}),
    ...(deps.fetch ? { fetch: deps.fetch } : {}),
    ...(deps.caCertPath ? { caCertPath: deps.caCertPath } : {}),
    ...(deps.timeoutMs === undefined ? {} : { timeoutMs: deps.timeoutMs }),
  });
  return { project, port, credential: cred.credential };
}

/**
 * Форж по каталогу панели, который уже решила загрузка (`panelWiring` → `panel.appData`): `null`
 * или нет — без панели. Каталог здесь не ищется: ядро в процессе теста с переданным каталогом
 * иначе прочло бы настоящие настройки форжа человека.
 */
export function forgeOfPanel(appData: string | null | undefined): (url: string) => RemoteForge {
  return (url) => forgeForRemote(url, { appData: appData ?? undefined });
}

/**
 * Хосты форжей для правила `forge-mcp-read-only` (P82): облака видов всегда, плюс сайт каждой
 * включённой настройки панели (своя инсталляция). Читается на каждом шаге — правка настроек
 * действует без перезапуска ядра; `null` каталога — только облака.
 */
export function forgeHostsOfPanel(appData: string | null | undefined): string[] {
  const hosts = new Set(Object.values(FORGE_CLOUD).map((url) => hostOf(url)));
  // Каждое включённое подключение (P207), не только основное: MCP форжа на хосте дополнительного
  // подключения — тоже форж.
  for (const connection of readPanelForge(appData).connections) {
    if (connection.enabled) hosts.add(hostOf(connection.siteUrl));
  }
  hosts.delete('');
  return [...hosts];
}
