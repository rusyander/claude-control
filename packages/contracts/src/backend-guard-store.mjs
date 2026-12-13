/**
 * Правила защиты бэкенда, которые ядро уже видело у репозитория, — вне копии и вне репозитория:
 * `<дом ядра>/backend-guard-rules/<sha256 ключа пути>.json`. Модель могла снести файл защиты
 * обходом (`rm -rf .claude`, маска в `cp`, переменная оболочки, удаление каталога через MCP), и
 * следующий чат начинался бы без правил. Ядро берёт для нового чата объединение этой записи,
 * журнала и файла сейчас и только ДОПИСЫВАЕТ запись; убрать правило может только человек —
 * настройками защиты в панели (сервер перезаписывает запись, снятие защиты её убирает).
 *
 * Здесь — одна раскладка для обеих сторон (ядро и сервер — разные процессы, импортов друг у друга
 * нет): каталог, ключ пути и разбор записи. Чтение и запись у каждой стороны свои.
 */
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import process from 'node:process';

/** Каталог записей в доме ядра. */
export const GUARD_RULES_DIR = 'backend-guard-rules';

/** Версия записи: другая — запись не читается (правила берутся из журнала и файла). */
export const GUARD_RULES_VERSION = 1;

/**
 * Ключ пути: настоящий путь (`realpath`), прямые косые, без префикса `\\?\` и косой в конце; на
 * Windows и macOS регистр свёрнут — тома там его не различают. Сторона сама даёт настоящий путь:
 * ядро — длинную форму с диска, сервер — `realpathSync.native`.
 */
export function guardRulesKey(realPath, os = process.platform) {
  let key = String(realPath)
    .replace(/^\\\\\?\\/, '')
    .replace(/\\/g, '/');
  while (key.length > 1 && key.endsWith('/') && !/^[A-Za-z]:\/$/.test(key)) key = key.slice(0, -1);
  return os === 'win32' || os === 'darwin' ? key.toLowerCase() : key;
}

/** Файл записи репозитория в доме ядра. */
export function guardRulesFile(coreHome, realPath, os = process.platform) {
  const hash = createHash('sha256').update(guardRulesKey(realPath, os)).digest('hex');
  return join(coreHome, GUARD_RULES_DIR, `${hash}.json`);
}

/** Строки массива; не массив — пусто. */
const strings = (value) =>
  Array.isArray(value) ? value.filter((item) => typeof item === 'string') : [];

/** Запись для файла: правила целиком, ключ пути (для человека, читающего каталог) и время. */
export function guardRulesRecord(realPath, rules, os = process.platform, at = new Date()) {
  const config = {
    ...(typeof rules.lang === 'string' ? { lang: rules.lang } : {}),
    prodMarkers: strings(rules.prodMarkers),
    disabled: strings(rules.disabled),
  };
  return {
    version: GUARD_RULES_VERSION,
    repo: guardRulesKey(realPath, os),
    rules: config,
    at: at.toISOString(),
  };
}

/** Правила из текста записи; кривая запись, другая версия — `null`. */
export function parseGuardRules(text) {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  if (parsed.version !== GUARD_RULES_VERSION) return null;
  const rules = parsed.rules;
  if (!rules || typeof rules !== 'object' || Array.isArray(rules)) return null;
  return {
    ...(typeof rules.lang === 'string' ? { lang: rules.lang } : {}),
    prodMarkers: strings(rules.prodMarkers),
    disabled: strings(rules.disabled),
  };
}
