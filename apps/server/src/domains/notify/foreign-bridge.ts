import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { readJsonFile } from '../../lib/safe-io/safe-io.ts';

/**
 * Свой мост агента в Telegram: хук в настройках Claude Code, который сам пишет
 * владельцу (вопросы и права, «агент ждёт ответа» в конце хода). Он работает
 * помимо панели и о её карточках не знает, поэтому панель о сессиях вне себя
 * «Агент ждёт вас» тогда не шлёт — второе сообщение о том же ходе было бы
 * дублем. Вопросы и права мост сам уступает панели, когда её бот ответов их
 * правда доставляет (`GET /api/outside/relay`, `keepsPromise`).
 *
 * Признак — команда любого хука со словом «telegram», кроме хуков самой панели
 * (`outside-relay-hook`). Как у `same-bot.ts`, по виду записи, без запуска.
 */

const PANEL_HOOK = /outside-relay-hook/i;
/** Отказ моста от пересылки (`CLAUDE_TG_RELAY=0`) — его же правило. */
const OFF = /^(0|off|false|no)$/i;
/** Путь скрипта в команде хука: в кавычках или без. */
const SCRIPT = /"([^"]+\.[cm]?js)"|'([^']+\.[cm]?js)'|(\S+\.[cm]?js)/g;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** Команды хуков одного файла настроек; `event` — только этого события. */
function hookCommands(settings: unknown, event?: string): string[] {
  if (!isRecord(settings) || !isRecord(settings.hooks)) return [];
  const out: string[] = [];
  for (const [name, entries] of Object.entries(settings.hooks)) {
    if (event && name !== event) continue;
    if (!Array.isArray(entries)) continue;
    for (const entry of entries) {
      if (!isRecord(entry) || !Array.isArray(entry.hooks)) continue;
      for (const hook of entry.hooks) {
        if (isRecord(hook) && typeof hook.command === 'string') out.push(hook.command);
      }
    }
  }
  return out;
}

/** Команды хуков файла; битый файл Claude Code и сам не читает — хуков в нём нет. */
function fileCommands(file: string, event?: string): string[] {
  try {
    return hookCommands(readJsonFile<unknown>(file, {}), event);
  } catch {
    return [];
  }
}

function bridgeCommands(settingsFiles: readonly string[], event?: string): string[] {
  return settingsFiles.flatMap((file) =>
    fileCommands(file, event).filter(
      (command) => /telegram/i.test(command) && !PANEL_HOOK.test(command),
    ),
  );
}

/** Стоит ли мост агента в Telegram хоть в одном из файлов настроек. */
export function hasForeignTelegramBridge(settingsFiles: readonly string[]): boolean {
  return bridgeCommands(settingsFiles).length > 0;
}

/** Файлы, по которым мост находит, чем писать. */
export interface BridgeFiles {
  settings: string;
  settingsLocal: string;
  /** `<каталог конфигурации>/.mcp-secrets.env` — файл секретов, который читает мост. */
  secretsEnv: string;
}

/** Блок `env` файла настроек: Claude Code отдаёт его окружению сессии, а с ним — хукам. */
function envBlock(file: string): Record<string, string> {
  try {
    const env = readJsonFile<Record<string, unknown>>(file, {}).env;
    if (!isRecord(env)) return {};
    return Object.fromEntries(
      Object.entries(env).filter((pair): pair is [string, string] => typeof pair[1] === 'string'),
    );
  } catch {
    return {};
  }
}

/** Файл `KEY=VALUE` по правилам моста (`readEnvFile` его ядра инбокса). */
function readEnvFile(file: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of readFileSync(file, 'utf8').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    const quoted =
      value.length >= 2 &&
      ((value[0] === '"' && value.at(-1) === '"') || (value[0] === "'" && value.at(-1) === "'"));
    if (quoted) value = value.slice(1, -1);
    if (key) out[key] = value;
  }
  return out;
}

/** Ядро инбокса лежит рядом со слоем хуков: `<hooks>/../mcp-servers/telegram-inbox`. */
function corePresent(commands: readonly string[], env: Record<string, string>): boolean {
  if (env.TG_RELAY_CORE) return existsSync(env.TG_RELAY_CORE);
  return commands.some((command) =>
    [...command.matchAll(SCRIPT)].some((match) => {
      const script = match[1] ?? match[2] ?? match[3] ?? '';
      if (!/telegram/i.test(script)) return false;
      const core = join(dirname(script), '..', 'mcp-servers', 'telegram-inbox', 'inbox-core.mjs');
      return existsSync(core);
    }),
  );
}

/**
 * Может ли мост правда написать: стоит (в событии `event`, если задано), не выключен
 * `CLAUDE_TG_RELAY` и находит бота и чат — правило его `openInbox`: ядро инбокса рядом
 * со слоем хуков, `TELEGRAM_BOT_TOKEN` и `TELEGRAM_CHAT_ID` из файла секретов, поверх —
 * из окружения хука. Без них мост молча выходит, хотя запись о заметке уже сделал
 * (ревью N1): панель, промолчав по такой записи, оставила бы ход без сообщения.
 *
 * Окружение хука — это окружение сессии: `env` процесса панели (тот же пользователь) и
 * блоки `env` настроек поверх. Чего панель не видит (переменная только в терминале
 * сессии), то считается отсутствующим — тогда пишет и панель: дубль лучше потери.
 */
export function bridgeCanSend(
  files: BridgeFiles,
  env: NodeJS.ProcessEnv = process.env,
  event?: string,
): boolean {
  const commands = bridgeCommands([files.settings, files.settingsLocal], event);
  if (commands.length === 0) return false;
  const hookEnv: Record<string, string> = {
    ...Object.fromEntries(
      Object.entries(env).filter((pair): pair is [string, string] => typeof pair[1] === 'string'),
    ),
    ...envBlock(files.settings),
    ...envBlock(files.settingsLocal),
  };
  if (OFF.test((hookEnv.CLAUDE_TG_RELAY ?? '').trim())) return false;
  if (!corePresent(commands, hookEnv)) return false;
  const secretsFile = hookEnv.TG_RELAY_SECRETS_FILE || hookEnv.MCP_SECRETS_FILE || files.secretsEnv;
  const merged: Record<string, string> = {};
  try {
    if (existsSync(secretsFile)) {
      for (const [key, value] of Object.entries(readEnvFile(secretsFile))) {
        if (key.startsWith('TELEGRAM_')) merged[key] = value;
      }
    }
  } catch {
    // Файл не прочесть — мосту тоже: секретов из него нет.
  }
  for (const [key, value] of Object.entries(hookEnv)) {
    if (key.startsWith('TELEGRAM_') && value) merged[key] = value;
  }
  return Boolean(merged.TELEGRAM_BOT_TOKEN && merged.TELEGRAM_CHAT_ID);
}
