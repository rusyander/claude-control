import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { currentOs, homeDir, type OsKind } from '../../platform/os-kind.ts';
import { joinPath } from '../../platform/paths.ts';
import type { InventorySession, SubagentModelEnv } from '../adapter.types.ts';
import { localLayerSettings } from './local-layer-carry.ts';
import { claudeConfigDir, readSettingsJson, userLayerFiles } from './user-layer.ts';

/**
 * Окружение выбора модели подагента сеанса Claude Code (D1): то, что увидит процесс CLI. Порядок
 * CLI 2.1.322 (`applyConfigEnvironmentVariables` / `routeAfterVerdict`): пин запуска (окружение
 * процесса) < `env` глобального конфига (`.claude.json`; применяется и при `--setting-sources ''`)
 * < `env` источников настроек user < project < local < `--settings` ядра < управляемые настройки
 * (policy). В `on` файлы читает сам CLI (источники сужены `sources` / `carry.settingSources`), вне
 * `on` — `--setting-sources ''`, и `env` файлов человека несёт `--settings` ядра (`planClaude`:
 * локальный слой, поверх него файлы человека).
 *
 * Как CLI: значение `env` настроек приводится к строке (`z.coerce.string`: `true` → `"true"`,
 * `1` → `"1"`), ведущий BOM файла снимается, на Windows имя переменной без учёта регистра
 * (окружение процесса там регистронезависимо: `claude_code_subagent_model` действует).
 *
 * Управляемый уровень CLI — первый непустой из server-managed (`remote-settings.json` каталога
 * настроек) > MDM (HKLM `SOFTWARE\Policies\ClaudeCode`, plist macOS) > `managed-settings.json` +
 * `managed-settings.d` > HKCU (только без источника администратора); `managedSourcesBehavior:
 * "merge"`, задержанные до входа в организацию части и `policyHelper` меняют этот порядок. Ядро
 * повторяет его там, где ответ однозначен: ни один читаемый источник переменных подагента не
 * называет — уровня нет; ровно один непустой источник (не server-managed) — его `env` старше всех.
 * Иначе (несколько непустых, server-managed — CLI берёт его не у каждой учётки, `policyHelper`)
 * судья не угадывает: чтение бросает, суд отказывает `subagent-model-unknown`. Plist macOS ядро
 * не разбирает: есть такой файл — тоже неизвестно (бросает).
 */

export const SUBAGENT_MODEL_VAR = 'CLAUDE_CODE_SUBAGENT_MODEL';
export const SUBAGENT_FORCE_VAR = 'CLAUDE_CODE_SUBAGENT_MODEL_FORCE';
const SUBAGENT_VARS = [SUBAGENT_MODEL_VAR, SUBAGENT_FORCE_VAR] as const;

/** Логическая переменная CLI (`N.bool`): `1|true|yes|on` без учёта регистра и пробелов. */
const truthy = (value: string): boolean =>
  ['1', 'true', 'yes', 'on'].includes(value.toLowerCase().trim());

interface EnvLayer {
  origin: string;
  env: Record<string, unknown>;
}

/** Источники, которые читает судья; тесты подменяют ОС, каталог политики и реестр. */
export interface SubagentEnvSources {
  os?: OsKind;
  /** Каталог `managed-settings.json` / `managed-settings.d`; нет — путь CLI для ОС. */
  managedDir?: string;
  /** Значение `Settings` ключа политики реестра (win32); `null` — ключа или значения нет. */
  registry?: (hive: 'HKLM' | 'HKCU') => string | null;
  /** Plist управляемых настроек macOS (darwin); нет — пути домена `com.anthropic.claudecode`. */
  macPlists?: readonly string[];
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Значение переменной слоя, как его увидит процесс CLI: строка или `undefined`. */
function valueOf(env: Record<string, unknown>, name: string, os: OsKind): string | undefined {
  // Регистронезависимое окружение: из двух записей одного имени действует последняя.
  const hit =
    os === 'win32'
      ? Object.entries(env).findLast(([key]) => key.toUpperCase() === name)
      : Object.hasOwn(env, name)
        ? [name, env[name]]
        : undefined;
  return hit === undefined || hit[1] === undefined ? undefined : String(hit[1]);
}

const namesSubagentVar = (env: Record<string, unknown>, os: OsKind): boolean =>
  SUBAGENT_VARS.some((name) => valueOf(env, name, os) !== undefined);

/** Разобранный файл настроек; файла нет или он не разобран — `null` (CLI его тоже не применит). */
function settingsOf(path: string): Record<string, unknown> | null {
  if (!existsSync(path)) return null;
  try {
    const parsed = readSettingsJson(path);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** `env` файла настроек; файла нет, он не разобран (BOM разбору не мешает) — слоя нет. */
function fileEnv(path: string, origin: string): EnvLayer | null {
  const env = settingsOf(path)?.env;
  return isRecord(env) ? { origin: `${origin} ${path}`, env } : null;
}

/**
 * Глобальный конфиг CLI (`z_()`): прежний `<каталог настроек>/.config.json`, если он есть и не пуст,
 * иначе `.claude.json` в `CLAUDE_CONFIG_DIR` или в доме (`-custom-oauth` — при своём адресе входа).
 */
function globalConfigFile(pin: Record<string, string>, os: OsKind): string {
  const legacy = join(claudeConfigDir(pin, os), '.config.json');
  try {
    if (statSync(legacy).size > 0) return legacy;
  } catch {
    // Прежнего файла нет — текущий.
  }
  const suffix = pin.CLAUDE_CODE_CUSTOM_OAUTH_URL ? '-custom-oauth' : '';
  return join(pin.CLAUDE_CONFIG_DIR || homeDir(pin, os), `.claude${suffix}.json`);
}

/** Файлы настроек в порядке старшинства, которые сеанс применит (`on` — сужение источников). */
function settingsLayers(
  pin: Record<string, string>,
  cwd: string,
  repoLayer: boolean,
  session: InventorySession,
): EnvLayer[] {
  const [user, project, local] = userLayerFiles(pin, cwd, true);
  const files = [
    { name: 'user', file: user! },
    { name: 'project', file: project! },
    { name: 'local', file: local! },
  ].filter((f) => repoLayer || f.name === 'user');
  const loaded =
    session.ran !== 'on'
      ? null
      : session.sources === 'user'
        ? ['user']
        : (session.carry?.settingSources ?? ['user', 'project', 'local']);
  const picked = loaded ? files.filter((f) => loaded.includes(f.name as never)) : files;
  const via = loaded ? '' : ' (via core --settings)';
  return picked.flatMap((f) => fileEnv(f.file.path, `${f.name} settings${via}`) ?? []);
}

/** Каталог управляемых настроек CLI (`oE()`). */
function managedDirOf(os: OsKind): string {
  if (os === 'win32') return 'C:\\Program Files\\ClaudeCode';
  if (os === 'darwin') return '/Library/Application Support/ClaudeCode';
  return '/etc/claude-code';
}

const REGISTRY_TTL_MS = 60_000;

type Hive = 'HKLM' | 'HKCU';

const queryRegistry = (hive: Hive): string =>
  execFileSync('reg', ['query', `${hive}\\SOFTWARE\\Policies\\ClaudeCode`, '/v', 'Settings'], {
    encoding: 'utf8',
    timeout: 5_000,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'ignore'],
  });

/**
 * `reg query <hive>\SOFTWARE\Policies\ClaudeCode /v Settings`, как читает CLI. Ключа нет — код 1,
 * `null`; иной сбой (срок, нет reg.exe) — неизвестно, бросает. CLI читает MDM на старте — минута
 * памяти не беднее его и не держит цикл ядра на каждом суде. `query`, `now` — для тестов.
 */
export function createRegistryReader(
  query: (hive: Hive) => string = queryRegistry,
  now: () => number = Date.now,
): (hive: Hive) => string | null {
  // Сбой помнится так же, как значение: зависший reg.exe не держит цикл ядра на каждом суде.
  const memo = new Map<Hive, { at: number; value: string | null; error?: unknown }>();
  return (hive) => {
    const held = memo.get(hive);
    if (held && now() - held.at < REGISTRY_TTL_MS) {
      if (held.error !== undefined) throw held.error;
      return held.value;
    }
    let value: string | null;
    try {
      value = /^\s+Settings\s+REG_(?:EXPAND_)?SZ\s+(.+)$/m.exec(query(hive))?.[1]?.trim() ?? null;
    } catch (error) {
      if ((error as { status?: number }).status !== 1) {
        memo.set(hive, { at: now(), value: null, error });
        throw error;
      }
      value = null;
    }
    memo.set(hive, { at: now(), value });
    return value;
  };
}

const readRegistry = createRegistryReader();

interface ManagedSource {
  kind: 'remote' | 'mdm' | 'file' | 'hkcu';
  origin: string;
  settings: Record<string, unknown>;
}

function registrySource(
  text: string | null,
  kind: 'mdm' | 'hkcu',
  origin: string,
): ManagedSource | null {
  if (text === null) return null;
  try {
    const parsed: unknown = JSON.parse(text);
    return isRecord(parsed) ? { kind, origin, settings: parsed } : null;
  } catch {
    return null;
  }
}

/** `managed-settings.json`, поверх — `managed-settings.d/*.json` по имени (поздний старше). */
function managedFileSource(dir: string): ManagedSource | null {
  const base = join(dir, 'managed-settings.json');
  const parts: { path: string; settings: Record<string, unknown> }[] = [];
  const own = settingsOf(base);
  if (own) parts.push({ path: base, settings: own });
  const dropIns = join(dir, 'managed-settings.d');
  let names: string[] = [];
  try {
    // Как CLI (`kwa`/`ehe`): файл или ссылка, `.json`, без ведущей точки; порядок — `.sort()`.
    names = readdirSync(dropIns, { withFileTypes: true })
      .filter(
        (e) =>
          (e.isFile() || e.isSymbolicLink()) && e.name.endsWith('.json') && !e.name.startsWith('.'),
      )
      .map((e) => e.name)
      .sort();
  } catch {
    // Каталога нет — только основной файл.
  }
  for (const name of names) {
    const settings = settingsOf(join(dropIns, name));
    if (settings) parts.push({ path: join(dropIns, name), settings });
  }
  if (parts.length === 0) return null;
  const env: Record<string, unknown> = {};
  const settings: Record<string, unknown> = {};
  for (const part of parts) {
    Object.assign(settings, part.settings);
    if (isRecord(part.settings.env)) Object.assign(env, part.settings.env);
  }
  settings.env = env;
  return { kind: 'file', origin: parts.map((p) => p.path).join(' + '), settings };
}

/**
 * Plist домена `com.anthropic.claudecode` (MDM macOS): пользовательский управляемый, общий
 * управляемый, пользовательские настройки. Пути — соглашение macOS для домена: ветка darwin в
 * сборке CLI под Windows вырезана, сверить её с кодом CLI нельзя.
 */
function macPlistsOf(): string[] {
  const user = process.env.USER ?? '';
  const domain = 'com.anthropic.claudecode.plist';
  return [
    ...(user ? [joinPath('darwin', '/Library/Managed Preferences', user, domain)] : []),
    joinPath('darwin', '/Library/Managed Preferences', domain),
    joinPath('darwin', homeDir(), 'Library/Preferences', domain),
  ];
}

/** Непустые управляемые источники в порядке старшинства CLI. */
function managedSources(pin: Record<string, string>, os: OsKind, src: SubagentEnvSources) {
  if (os === 'darwin') {
    // Plist ядро не разбирает (бинарный формат): есть файл — не угадать, что применит CLI.
    const plist = (src.macPlists ?? macPlistsOf()).find((p) => existsSync(p));
    if (plist) throw new Error(`managed preferences plist present (${plist}): it is unread`);
  }
  const remotePath = join(claudeConfigDir(pin, os), 'remote-settings.json');
  const remote = settingsOf(remotePath);
  const registry = os === 'win32' ? (src.registry ?? readRegistry) : null;
  const all = [
    remote
      ? { kind: 'remote' as const, origin: `server-managed ${remotePath}`, settings: remote }
      : null,
    registry ? registrySource(registry('HKLM'), 'mdm', 'HKLM policy key') : null,
    managedFileSource(src.managedDir ?? managedDirOf(os)),
  ].filter((s): s is ManagedSource => s !== null && Object.keys(s.settings).length > 0);
  // HKCU — только когда источника администратора нет (`IGs()`).
  if (registry && !all.some((s) => s.kind === 'mdm' || s.kind === 'file')) {
    const hkcu = registrySource(registry('HKCU'), 'hkcu', 'HKCU policy key');
    if (hkcu && Object.keys(hkcu.settings).length > 0) all.push(hkcu);
  }
  return all;
}

/** Слой управляемых настроек: нет — `null`; не угадать, что применит CLI, — бросает. */
function managedLayer(
  pin: Record<string, string>,
  os: OsKind,
  src: SubagentEnvSources,
): EnvLayer | null {
  const present = managedSources(pin, os, src);
  const helper = present.find((s) => 'policyHelper' in s.settings || 'policyHelpers' in s.settings);
  if (helper)
    throw new Error(
      `managed settings name a policy helper (${helper.origin}): its output is unread`,
    );
  const naming = present.filter(
    (s) => isRecord(s.settings.env) && namesSubagentVar(s.settings.env, os),
  );
  if (naming.length === 0) return null;
  if (present.length > 1)
    throw new Error(
      `subagent model set in managed settings while ${present.length} managed sources are present (${present.map((s) => s.origin).join(', ')}): their composition is not mirrored`,
    );
  const only = naming[0]!;
  if (only.kind === 'remote')
    throw new Error(
      `subagent model set in server-managed settings (${only.origin}): the CLI applies them only to an account that receives them`,
    );
  return {
    origin: `managed settings ${only.origin}`,
    env: only.settings.env as Record<string, unknown>,
  };
}

export function claudeSubagentModelEnv(
  pin: Record<string, string>,
  cwd: string,
  repoLayer: boolean,
  session: InventorySession,
  sources: SubagentEnvSources = {},
): SubagentModelEnv {
  const os = sources.os ?? currentOs();
  const localEnv = localLayerSettings(session.carry).env;
  const carried: EnvLayer = { origin: 'local layer (core --settings)', env: localEnv };
  const files = settingsLayers(pin, cwd, repoLayer, session);
  const globalPath = globalConfigFile(pin, os);
  const global = fileEnv(globalPath, 'global config');
  const managed = managedLayer(pin, os, sources);
  // `on`: файлы CLI, затем `--settings` ядра; вне `on`: в `--settings` локальный слой, затем файлы.
  const layers: EnvLayer[] = [
    { origin: 'launch env', env: pin },
    ...(global ? [global] : []),
    ...(session.ran === 'on' ? [...files, carried] : [carried, ...files]),
    ...(managed ? [managed] : []),
  ];
  const last = (name: string): { value: string; origin: string } | null => {
    let got: { value: string; origin: string } | null = null;
    for (const layer of layers) {
      const value = valueOf(layer.env, name, os);
      if (value !== undefined) got = { value, origin: layer.origin };
    }
    return got;
  };
  const model = last(SUBAGENT_MODEL_VAR);
  const force = last(SUBAGENT_FORCE_VAR);
  // `xce()` CLI: пусто или `inherit` — модель сеанса.
  const named = model && model.value !== '' && model.value !== 'inherit' ? model.value : null;
  const on = force !== null && truthy(force.value);
  return {
    model: named,
    force: on,
    source: model ? `${SUBAGENT_MODEL_VAR} from ${model.origin}` : `${SUBAGENT_MODEL_VAR} unset`,
    ...(on ? { forceSource: `${SUBAGENT_FORCE_VAR} from ${force.origin}` } : {}),
  };
}
