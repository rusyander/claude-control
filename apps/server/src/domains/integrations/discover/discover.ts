import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type {
  DiscoveredIntegration,
  IntegrationDiscovery,
  IntegrationId,
  IntegrationStatus,
  IntegrationsSettings,
} from '@agentdeck/contracts';
import { INTEGRATION_ORDER } from '@agentdeck/contracts/integrations';
import {
  connectionIdFrom,
  hostOfUrl,
  sameHost,
  type Connection,
  type ConnectionKind,
} from '@agentdeck/contracts/integration-connections';
import {
  connectionsFor,
  connectionTokenId,
  isConnectionKind,
  readConnectionToken,
  saveConnection,
} from '../connections/connections.ts';
import type { AppStore } from '../../../lib/app-store/app-store.ts';
import { maskKey } from '../../../lib/provider-keys/provider-keys.ts';
import { readJsonFile } from '../../../lib/safe-io/safe-io.ts';
import { readEnvLookup } from '../../env/env.ts';
import { invalidField } from '../errors.ts';
import {
  describeIntegration,
  readIntegrations,
  readToken,
  writeSettings,
  writeToken,
} from '../store/store.ts';
import { readLaunch, type RawServer, type VarLookup } from './launch.ts';
import { recognize } from './signatures.ts';

/**
 * «Найти уже подключённые»: интеграции, которые человек уже завёл как
 * MCP-серверы, — без повторного ввода адреса и ключа (владелец 10.10.2026).
 *
 * Смотрим туда же, откуда серверы берёт сам Claude Code: `mcpServers` в
 * `~/.claude.json` (общий блок и блоки проектов) и `.mcp.json` в корне каждого
 * известного проекта. Ключ найденного сервера НЕ покидает этот модуль: наружу —
 * маска; перенос называет кандидата по `key`, и сервер читает ключ заново из
 * того же источника, а не принимает его от клиента.
 */

export interface DiscoverPaths {
  /** `~/.claude.json`. */
  mcpConfig: string;
  /** `settings.json` и `settings.local.json`: их `env` получает каждый сервер. */
  settings: string;
  settingsLocal: string;
  /** Файл секретов панели (`.mcp-secrets.env`). */
  secretsEnv: string;
}

export interface DiscoverDeps {
  paths: DiscoverPaths;
  store: AppStore;
  appDataDir: string;
}

/** Кандидат с ключом — живёт только внутри сервера. */
interface Candidate extends Omit<
  DiscoveredIntegration,
  'hasToken' | 'maskedToken' | 'alreadyConnected' | 'replaces'
> {
  token: string;
}

interface ServerEntry {
  name: string;
  raw: RawServer;
  source: DiscoveredIntegration['source'];
  project?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function serversOf(block: unknown): [string, RawServer][] {
  return isRecord(block)
    ? Object.entries(block).filter((entry): entry is [string, RawServer] => isRecord(entry[1]))
    : [];
}

/**
 * Свой переходник панели (`tools/mcp/atlassian.mjs`) — не чужое подключение:
 * он ходит в эту же панель, и «перенести» из него нечего.
 */
function isOwnProxy(raw: RawServer): boolean {
  const env = isRecord(raw.env) ? raw.env : {};
  const args = Array.isArray(raw.args) ? raw.args.join(' ') : '';
  return 'AGENTDECK_URL' in env || /tools[\\/]mcp[\\/]atlassian\.mjs/.test(args);
}

function collectServers(paths: DiscoverPaths, store: AppStore): ServerEntry[] {
  const config = readJsonFile<Record<string, unknown>>(paths.mcpConfig, {});
  const entries: ServerEntry[] = [];
  // Выключенные панелью серверы (`mcpServersDisabled`) — тоже подключения
  // человека: выключил сервер он, а интеграция ему может быть нужна.
  for (const block of [config.mcpServers, config.mcpServersDisabled]) {
    for (const [name, raw] of serversOf(block)) entries.push({ name, raw, source: 'user' });
  }

  const projects = new Set<string>();
  const projectBlocks = isRecord(config.projects) ? config.projects : {};
  for (const [project, value] of Object.entries(projectBlocks)) {
    projects.add(project);
    if (!isRecord(value)) continue;
    for (const [name, raw] of serversOf(value.mcpServers)) {
      entries.push({ name, raw, source: 'project', project });
    }
  }
  for (const project of store.getProjects()) projects.add(project.path);

  for (const project of projects) {
    const file = join(project, '.mcp.json');
    if (!existsSync(file)) continue;
    const local = readJsonFile<Record<string, unknown>>(file, {});
    for (const [name, raw] of serversOf(local.mcpServers)) {
      entries.push({ name, raw, source: 'mcp-json', project });
    }
  }
  return entries.filter((entry) => !isOwnProxy(entry.raw));
}

function candidateKey(entry: ServerEntry, id: IntegrationId): string {
  return [entry.source, entry.project ?? '', entry.name, id].join('|');
}

/** Найти кандидатов вместе с ключами. Ключи — только для `applyDiscovered`. */
function scan(deps: DiscoverDeps): { candidates: Candidate[]; scanned: number } {
  const lookup = readEnvLookup(
    deps.paths.settings,
    deps.paths.secretsEnv,
    deps.paths.settingsLocal,
  );
  const inherited: VarLookup = (name) => lookup[name] ?? process.env[name];
  const servers = collectServers(deps.paths, deps.store);
  const candidates: Candidate[] = [];
  const seen = new Set<string>();

  for (const entry of servers) {
    const launched = readLaunch(entry.raw, inherited);
    for (const found of recognize(launched, inherited)) {
      // Один и тот же доступ, описанный в нескольких местах (общий блок и
      // проект), — один кандидат: иначе карточка предлагала бы перенести одно
      // и то же дважды.
      const same = [found.id, found.fields.baseUrl ?? '', found.token].join('|');
      if (seen.has(same)) continue;
      seen.add(same);
      candidates.push({
        key: candidateKey(entry, found.id),
        id: found.id,
        server: entry.name,
        source: entry.source,
        ...(entry.project ? { project: entry.project } : {}),
        launch: launched.launch,
        package: launched.package,
        fields: Object.fromEntries(
          Object.entries(found.fields).filter(([, value]) => value !== ''),
        ),
        missing: found.required.filter((field) =>
          field === 'token' ? !found.token : !found.fields[field],
        ),
        token: found.token,
      });
    }
  }
  // Порядок карточки — порядок интеграций в настройках, а не серверов в файле.
  const rank = (id: IntegrationId): number => INTEGRATION_ORDER.indexOf(id);
  candidates.sort((a, b) => rank(a.id) - rank(b.id));
  return { candidates, scanned: servers.length };
}

const sameUrl = (a: string, b: string): boolean =>
  a.trim().replace(/\/+$/, '') === b.trim().replace(/\/+$/, '');

/** Облако форжа для находки без адреса (gitlab.com / github.com) — как у подключения. */
const CLOUD: Readonly<Record<'gitlab' | 'github', string>> = {
  gitlab: 'https://gitlab.com',
  github: 'https://github.com',
};

/** Куда ляжет находка системы с подключениями: id подключения и новое ли оно. */
interface Target {
  kind: ConnectionKind;
  id: string;
  fresh: boolean;
}

function siteOf(kind: ConnectionKind, candidate: Candidate): string {
  const baseUrl = candidate.fields.baseUrl ?? '';
  if (baseUrl.trim() || kind === 'jira' || kind === 'confluence') return baseUrl;
  return CLOUD[kind];
}

/** Основным уже пользуются: адрес, ключ или включено — тогда другой хост его не затирает. */
function inUse(deps: DiscoverDeps, primary: Connection): boolean {
  if (primary.enabled || readConnectionToken(deps.appDataDir, primary)) return true;
  return primary.baseUrl.trim() !== '';
}

/**
 * Подключение находки (P207). Хост находки совпал с подключением — замена именно его (основного или
 * дополнительного); другой хост при занятом основном — НОВОЕ дополнительное (id из хоста), а не
 * затирание основного; основное пустое — оно. Интеграции без подключений (TMS, Telegram) — нет цели.
 */
function targetOf(
  deps: DiscoverDeps,
  candidate: Candidate,
  taken: string[] = [],
): Target | undefined {
  if (!isConnectionKind(candidate.id)) return undefined;
  const kind = candidate.id;
  const connections = connectionsFor(deps.store, kind);
  const site = siteOf(kind, candidate);
  const same = site ? connections.find((c) => sameHost(site, c)) : undefined;
  if (same) return { kind, id: same.id, fresh: false };
  const primary = connections.find((c) => c.primary);
  if (!primary || !inUse(deps, primary) || !hostOfUrl(site))
    return { kind, id: kind, fresh: false };
  const ids = [...connections.map((c) => c.id), ...taken];
  return { kind, id: connectionIdFrom(hostOfUrl(site), kind, ids), fresh: true };
}

/** Сохранённое по цели: основное — настройка вида, дополнительное — его запись и ключ. */
function savedOf(
  deps: DiscoverDeps,
  candidate: Candidate,
  target: Target | undefined,
): { current: Record<string, unknown>; token: string } {
  if (target && target.id !== target.kind) {
    const connection = connectionsFor(deps.store, target.kind).find((c) => c.id === target.id);
    return {
      current: (connection ?? {}) as unknown as Record<string, unknown>,
      token: connection ? (readConnectionToken(deps.appDataDir, connection) ?? '') : '',
    };
  }
  return {
    current: readIntegrations(deps.store)[candidate.id] as unknown as Record<string, unknown>,
    token: readToken(deps.appDataDir, candidate.id) ?? '',
  };
}

/** Сравнить с тем, что уже подключено: тот же доступ или замена другого. */
function compare(
  deps: DiscoverDeps,
  candidate: Candidate,
): Pick<DiscoveredIntegration, 'alreadyConnected' | 'replaces'> {
  const target = targetOf(deps, candidate);
  // Новое подключение ничего не заменяет и ещё не подключено.
  if (target?.fresh) return { alreadyConnected: false, replaces: false };
  const { current, token } = savedOf(deps, candidate, target);
  const differs = Object.entries(candidate.fields).filter(([field, value]) => {
    const saved = typeof current[field] === 'string' ? (current[field] as string) : '';
    // Вид установки дописывает живая проверка — пустой в находке не спорит с ним.
    if (field === 'deployment') return false;
    return !sameUrl(saved, value);
  });
  const tokenDiffers = Boolean(candidate.token) && token !== candidate.token;
  return {
    alreadyConnected: current.enabled === true && !tokenDiffers && differs.length === 0,
    replaces:
      (tokenDiffers && Boolean(token)) ||
      differs.some(([field]) => typeof current[field] === 'string' && current[field] !== ''),
  };
}

/**
 * Перенос в дополнительное подключение: замена того же хоста — поверх его полей (подпись
 * остаётся), новое — подпись по хосту. Ключ пишется в ключ подключения, итог прежней проверки
 * забывается — он был про другой доступ.
 */
function writeExtra(deps: DiscoverDeps, candidate: Candidate, target: Target): void {
  const old = connectionsFor(deps.store, target.kind).find((c) => c.id === target.id);
  const label = old?.label || hostOfUrl(siteOf(target.kind, candidate));
  const field = (name: string, fallback: string): string => candidate.fields[name] ?? fallback;
  const fields =
    target.kind === 'jira' || target.kind === 'confluence'
      ? {
          label,
          enabled: true,
          baseUrl: field('baseUrl', old?.baseUrl ?? ''),
          email: field('email', old?.email ?? ''),
          deployment: (field('deployment', old?.deployment ?? '') ||
            '') as Connection['deployment'],
        }
      : {
          label,
          enabled: true,
          baseUrl: field('baseUrl', old?.baseUrl ?? ''),
          repo: field('repo', old?.repo ?? ''),
        };
  saveConnection(deps.store, deps.appDataDir, target.kind, target.id, fields, candidate.token);
  deps.store.forgetIntegrationHealth(connectionTokenId(target.kind, target.id));
}

/** Что нашлось — без единого ключа: маска и признак «ключ есть». */
export function discoverIntegrations(deps: DiscoverDeps): IntegrationDiscovery {
  const { candidates, scanned } = scan(deps);
  return {
    scanned,
    found: candidates.map(({ token, ...candidate }) => ({
      ...candidate,
      hasToken: Boolean(token),
      maskedToken: token ? maskKey(token) : '',
      ...compare(deps, { ...candidate, token }),
    })),
  };
}

/**
 * Перенести выбранное. Кандидаты ищутся ЗАНОВО: между показом карточки и
 * нажатием конфигурацию могли поменять, а ключ от клиента сервер не принимает.
 * Отказ — до единой записи: неполный кандидат, исчезнувший или два кандидата
 * на одну интеграцию.
 */
export function applyDiscovered(deps: DiscoverDeps, keys: readonly string[]): IntegrationStatus[] {
  const { candidates } = scan(deps);
  const chosen = keys.map((key) => {
    const candidate = candidates.find((item) => item.key === key);
    if (!candidate) {
      throw invalidField(
        'keys',
        `сервер «${key}» больше не найден — обновите поиск`,
        'integration-discover-gone',
        {
          field: 'keys',
          key,
        },
      );
    }
    if (candidate.missing.length > 0) {
      throw invalidField(
        'keys',
        `у «${candidate.server}» не хватает: ${candidate.missing.join(', ')}`,
        'integration-discover-incomplete',
        { field: 'keys', server: candidate.server, missing: candidate.missing.join(', ') },
      );
    }
    return candidate;
  });
  // Два сервера одной системы — отказ только на одном хосте (P207): разные хосты — разные
  // подключения, второй сайт Jira переносится вместе с первым.
  const places = chosen.map((candidate) =>
    isConnectionKind(candidate.id)
      ? `${candidate.id}@${hostOfUrl(siteOf(candidate.id, candidate))}`
      : candidate.id,
  );
  const twiceAt = places.findIndex((place, index) => places.indexOf(place) !== index);
  if (twiceAt >= 0) {
    const twice = chosen[twiceAt]!.id;
    throw invalidField(
      'keys',
      `для «${twice}» выбрано два сервера — оставьте один`,
      'integration-discover-twice',
      { field: 'keys', id: twice },
    );
  }

  // Цели — до единой записи: новое дополнительное второй находки не должно занять id первой.
  const taken: string[] = [];
  const targets = chosen.map((candidate) => {
    const target = targetOf(deps, candidate, taken);
    if (target?.fresh) taken.push(target.id);
    return target;
  });
  const extra = chosen.filter((_, index) => {
    const target = targets[index];
    return target !== undefined && target.id !== target.kind;
  });
  for (const [index, candidate] of chosen.entries()) {
    const target = targets[index];
    if (!target || target.id === target.kind) continue;
    writeExtra(deps, candidate, target);
  }
  const primaries = chosen.filter((candidate) => !extra.includes(candidate));

  for (const candidate of primaries) {
    const current = readIntegrations(deps.store)[candidate.id];
    writeSettings(deps.store, candidate.id, {
      ...current,
      ...candidate.fields,
      enabled: true,
    } as IntegrationsSettings[typeof candidate.id]);
    writeToken(deps.appDataDir, candidate.id, candidate.token);
    // Прежний итог проверки был про другой доступ — до новой проверки его нет.
    deps.store.forgetIntegrationHealth(`int:${candidate.id}`);
  }
  return chosen.map((candidate) => describeIntegration(deps.store, deps.appDataDir, candidate.id));
}
