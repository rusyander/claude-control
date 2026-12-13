import { dirname, join, resolve } from 'node:path';
import type { GuardConfig } from '@agentdeck/contracts/backend-guard-script';
import {
  guardRulesFile,
  guardRulesRecord,
  parseGuardRules,
} from '@agentdeck/contracts/backend-guard-store';
import { currentOs, type OsKind } from './os-kind.ts';
import { longForm } from './paths.ts';
import { writeFileAtomic } from './safe-io/atomic-write.ts';
import { pathExists, readBytesSync } from './safe-io/files.ts';

/**
 * Защита бэкенда, которую человек поставил в проект (`.claude/backend-guard.json`): тот же
 * классификатор, что у хука в терминале (`@agentdeck/contracts/backend-guard-script` — байт в байт
 * файл, который панель кладёт в проект), и тот же файл настроек. Ядро судит им вызов в чате
 * панели (`policy/permit/guard-hold.ts`): узнанная команда ждёт ответа человека.
 *
 * - Включена, пока файл есть (как у прежнего брокера панели): доверие не нужно — настройки
 *   защиты только добавляют вопросы человеку, ничего не открывают.
 * - Поиск — от корня копии вверх до корня репозитория (каталог с `.git`-папкой или `.git`-файлом
 *   рабочей копии git) включительно, не выше 12 уровней. Корень подмодуля (`.git`-файл в
 *   `…/.git/modules/…`) поиск проходит дальше, в объемлющий репозиторий. Сам дом человека не
 *   проверяется (там `~/.claude` — настройки CLI, а не проект). Затем так же исходный репозиторий.
 * - Найденные файлы ОБЪЕДИНЯЮТСЯ (`unionGuard`): метки прода — все, выключено — только то, что
 *   выключено везде. Закоммиченный в ветку файл копии не снимает незакоммиченных меток человека
 *   в исходном репозитории, а файл подмодуля — меток объемлющего проекта.
 * - Кривой файл — `{}`: все правила включены, меток прода нет — как `readConfig` хука; проблема
 *   называется один раз при сборке контекста.
 * - Читается заново на каждом вызове (`read`), как хук: добавленное правило действует сразу.
 */

export { classify, mcpText } from '@agentdeck/contracts/backend-guard-script';
export type { GuardConfig, GuardHit } from '@agentdeck/contracts/backend-guard-script';

/** Путь настроек защиты от корня проекта. */
const CONFIG_REL = join('.claude', 'backend-guard.json');
/** Предел подъёма от корня копии: глубже проекты не вложены, а каждый вызов платит статами. */
const MAX_LEVELS = 12;

export interface BackendGuardLookup {
  /** Настройки защиты сейчас; `null` — файла нет ни в копии, ни в исходном репозитории. */
  read: () => GuardConfig | null;
  /** Файл есть, но не прочитан или не JSON-объект (на момент сборки) — защита всё равно включена. */
  problem?: string;
}

function sameDir(a: string, b: string, os: OsKind): boolean {
  const x = resolve(a);
  const y = resolve(b);
  return os === 'win32' ? x.toLowerCase() === y.toLowerCase() : x === y;
}

/**
 * Корень подмодуля: `.git` — файл со ссылкой в `…/.git/modules/…` объемлющего репозитория.
 * Рабочая копия (`git worktree`, `…/.git/worktrees/…`) — не подмодуль: над ней чужие каталоги.
 */
function submoduleRoot(dir: string): boolean {
  const bytes = readBytesSync(join(dir, '.git'));
  if (!('value' in bytes)) return false;
  const text = bytes.value.toString('utf8');
  return /^gitdir:\s*\S/m.test(text) && /[\\/]\.git[\\/]modules[\\/]/.test(text);
}

/**
 * Файлы настроек защиты над `root` (включительно) до корня репозитория; корень подмодуля поиск
 * проходит дальше, в объемлющий репозиторий.
 */
function findConfigs(root: string, home: string, os: OsKind): string[] {
  const found: string[] = [];
  let dir = resolve(root);
  for (let level = 0; level < MAX_LEVELS; level += 1) {
    if (!sameDir(dir, home, os)) {
      const file = join(dir, CONFIG_REL);
      if (pathExists(file)) found.push(file);
    }
    if (pathExists(join(dir, '.git')) && !submoduleRoot(dir)) return found;
    const up = dirname(dir);
    if (up === dir) return found;
    dir = up;
  }
  return found;
}

const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];

/** Настройки в одном виде: метки и выключенные — отсортированы без повторов. */
function normalGuard(config: GuardConfig): GuardConfig {
  const out: GuardConfig = {
    prodMarkers: [...new Set(strings(config.prodMarkers))].sort(),
    disabled: [...new Set(strings(config.disabled))].sort(),
  };
  if (typeof config.lang === 'string') out.lang = config.lang;
  return out;
}

/**
 * Объединение настроек защиты — строже каждой: метки прода всех, выключено только то, что
 * выключено в обеих. `null` — защиты нет в этой стороне.
 */
export function unionGuard(a: GuardConfig | null, b: GuardConfig | null): GuardConfig | null {
  if (!a) return b ? normalGuard(b) : null;
  if (!b) return normalGuard(a);
  const offB = new Set(strings(b.disabled));
  const lang = typeof b.lang === 'string' ? b.lang : a.lang;
  return normalGuard({
    prodMarkers: [...strings(a.prodMarkers), ...strings(b.prodMarkers)],
    disabled: strings(a.disabled).filter((rule) => offB.has(rule)),
    ...(typeof lang === 'string' ? { lang } : {}),
  });
}

/** Одни и те же правила (после приведения к одному виду). */
export function sameGuard(a: GuardConfig | null, b: GuardConfig | null): boolean {
  if (!a || !b) return a === b;
  return JSON.stringify(normalGuard(a)) === JSON.stringify(normalGuard(b));
}

function readConfig(file: string): { config: GuardConfig; problem?: string } {
  const bytes = readBytesSync(file);
  if ('absent' in bytes) return { config: {} };
  if (!('value' in bytes)) return { config: {}, problem: `${file}: ${bytes.unknown}` };
  try {
    const parsed: unknown = JSON.parse(bytes.value.toString('utf8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return { config: parsed as GuardConfig };
    }
    return { config: {}, problem: `${file}: not a JSON object` };
  } catch (error) {
    return { config: {}, problem: `${file}: ${(error as Error).message}` };
  }
}

export function backendGuardLookup(
  roots: readonly (string | undefined)[],
  home: string,
  os: OsKind = currentOs(),
): BackendGuardLookup {
  const where = roots.filter((r): r is string => typeof r === 'string' && r.length > 0);
  const locate = (): string[] => {
    const files: string[] = [];
    for (const root of where) {
      for (const file of findConfigs(root, home, os)) {
        if (!files.some((f) => sameDir(f, file, os))) files.push(file);
      }
    }
    return files;
  };
  const read = (): GuardConfig | null => {
    let config: GuardConfig | null = null;
    for (const file of locate()) config = unionGuard(config, readConfig(file).config);
    return config;
  };
  const problems = locate()
    .map((file) => readConfig(file).problem)
    .filter((p): p is string => typeof p === 'string');
  return problems.length > 0 ? { read, problem: problems.join('; ') } : { read };
}

/**
 * Правила, которые ядро уже видело у репозитория, — в доме ядра, вне копии и вне репозитория
 * (`@agentdeck/contracts/backend-guard-store`). Модель сносит файл защиты обходом (`rm -rf
 * .claude`, маска в `cp`, переменная оболочки, удаление каталога через MCP) — следующий чат берёт
 * правила отсюда. Ядро запись только дописывает (`keep` — объединение со свежим чтением, правила
 * растут); сужает её только сервер панели — настройки защиты, которые меняет человек.
 */
export interface KeptGuardRules {
  /** Записанные правила; нет записи или она кривая — `null`. */
  read: () => GuardConfig | null;
  /** Дописать увиденное: запись = объединение свежего чтения и `rules`; вернуть, что записано. */
  keep: (rules: GuardConfig) => GuardConfig | null;
}

export function keptGuardRules(
  coreHome: string,
  repo: string,
  os: OsKind = currentOs(),
): KeptGuardRules {
  const real = longForm(repo, os);
  const file = guardRulesFile(coreHome, real, os);
  const read = (): GuardConfig | null => {
    const bytes = readBytesSync(file);
    return 'value' in bytes ? parseGuardRules(bytes.value.toString('utf8')) : null;
  };
  const keep = (rules: GuardConfig): GuardConfig | null => {
    const before = read();
    const next = unionGuard(before, rules);
    if (!next || sameGuard(next, before)) return before;
    try {
      writeFileAtomic(file, `${JSON.stringify(guardRulesRecord(real, next, os), null, 2)}\n`, {
        os,
      });
      return next;
    } catch {
      // Дом ядра не пишется — правила этого чата держит журнал; следующий чат возьмёт файл.
      return before;
    }
  };
  return { read, keep };
}
