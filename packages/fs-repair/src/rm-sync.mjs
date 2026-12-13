/**
 * `@agentdeck/fs-repair` — починка `fs.rmSync` на сломанных сборках Node.
 *
 * Node 23.0–24.13 на Windows перенёс `rmSync` в C++, и тот МОЛЧА не удаляет путь с нелатинской
 * буквой (файл, каталог, с `force` и `recursive` тоже) — без исключения (nodejs/node#56049,
 * исправлено в 24.13.1 / 24.14.0). В том же диапазоне (и 25.0–25.3) ссылка на каталог без
 * `recursive` падает EISDIR, а битая ссылка молча остаётся (#61020). `unlinkSync`, `rmdirSync`
 * и `fs.promises.rm` исправны. Человек с кириллицей в профиле или пути проекта получал бы
 * брошенные файлы и вечные блокировки.
 *
 * Поэтому одна проба при старте процесса: удалить настоящий путь с «ü» и ссылку на каталог во
 * временном каталоге и прочитать назад. Только если что-то осталось, `fs.rmSync` заменяется
 * обёрткой: сначала настоящий `rmSync` (его проверки и ошибки — канонические), затем, если путь
 * всё ещё есть, свой обход поштучными `unlinkSync`/`rmdirSync`. `syncBuiltinESMExports()` —
 * чтобы обёртку видел и каждый `import { rmSync } from 'node:fs'`, а не только `fs.rmSync`.
 *
 * Простой ESM без зависимостей и без сборки: его грузят сервер и ядро под strip-types, vitest
 * (setupFiles) и голый `node tools/doctor.mjs`. Типы — `rm-sync.d.mts`.
 */
import { Buffer } from 'node:buffer';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { fileURLToPath, URL } from 'node:url';

/** Префикс каталогов пробы во временном каталоге — по нему же их узнаёт уборка. */
export const PROBE_PREFIX = 'agentdeck-rm-probe-';

/** Метка обёртки: под ней лежит исходный `rmSync`; повторная обёртка не наслаивается. */
export const REPAIRED = Symbol.for('agentdeck.fs-repair.rmSync');

const VERDICT = Symbol.for('agentdeck.fs-repair.verdict');

/** Те же коды, что повторяет сам Node (`lib/internal/fs/rimraf.js`) при `maxRetries`. */
const RETRY_CODES = new Set(['EBUSY', 'EMFILE', 'ENFILE', 'ENOTEMPTY', 'EPERM']);

function codeOf(error) {
  return error && typeof error === 'object' && 'code' in error ? error.code : undefined;
}

function toPath(path) {
  if (path instanceof URL) return fileURLToPath(path);
  if (Buffer.isBuffer(path)) return path.toString('utf8');
  return path;
}

function lstatOrNull(path) {
  return fs.lstatSync(path, { throwIfNoEntry: false }) ?? null;
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Ошибка той же формы, что у настоящего `rmSync` на каталоге без `recursive`. */
function isDirectoryError(path) {
  const error = new Error(`Path is a directory: rm returned EISDIR (is a directory) ${path}`);
  error.name = 'SystemError';
  error.code = 'ERR_FS_EISDIR';
  error.syscall = 'rm';
  error.path = path;
  error.info = { code: 'EISDIR', message: 'is a directory', path, syscall: 'rm' };
  return error;
}

/**
 * Файл или ссылка — одним `unlinkSync`: libuv снимает и ссылку на каталог, и junction Windows
 * (саму ссылку, не цель), и файл «только для чтения». Уже исчезнувший путь — цель достигнута.
 */
function unlinkEntry(path) {
  try {
    fs.unlinkSync(path);
  } catch (error) {
    if (codeOf(error) !== 'ENOENT') throw error;
  }
}

/** Коды, на которых Node обходит детей каталога (`lib/internal/fs/rimraf.js`, notEmptyErrorCodes). */
const NOT_EMPTY_CODES = new Set(['ENOTEMPTY', 'EEXIST', 'EPERM']);

/** `rmdirSync`; `false` — каталог не пуст, `true` — снят или уже исчез. Иные ошибки летят как есть. */
function rmdirEntry(path) {
  try {
    fs.rmdirSync(path);
    return true;
  } catch (error) {
    const code = codeOf(error);
    if (code === 'ENOENT') return true;
    if (NOT_EMPTY_CODES.has(code)) return false;
    throw error;
  }
}

// `stats` — из lstat: ссылка на каталог здесь не каталог, внутрь цели обход не заходит.
// Каталог — сначала `rmdirSync`, как у Node: занятый (EBUSY — чей-то cwd) падает до того, как
// тронут хоть один ребёнок; обход детей — только на «не пуст».
function removeEntry(path, stats) {
  if (!stats.isDirectory()) return unlinkEntry(path);
  if (rmdirEntry(path)) return;
  for (const name of fs.readdirSync(path)) {
    const child = join(path, name);
    const childStats = lstatOrNull(child);
    if (childStats) removeEntry(child, childStats);
  }
  try {
    fs.rmdirSync(path);
  } catch (error) {
    if (codeOf(error) !== 'ENOENT') throw error;
  }
}

/**
 * Удаление поштучными операциями с семантикой `fs.rmSync`: нет пути — `ENOENT`, если не
 * `force`; каталог без `recursive` — `ERR_FS_EISDIR`; ссылка удаляется сама, цель не трогается;
 * `maxRetries`/`retryDelay` — повтор на тех же кодах и с тем же линейным шагом, что у Node.
 */
export function removePath(path, options = {}) {
  const target = toPath(path);
  const force = options?.force === true;
  const recursive = options?.recursive === true;
  const maxRetries = options?.maxRetries ?? 0;
  const retryDelay = options?.retryDelay ?? 100;
  let stats;
  try {
    stats = fs.lstatSync(target);
  } catch (error) {
    if (codeOf(error) === 'ENOENT' && force) return;
    throw error;
  }
  if (stats.isDirectory() && !recursive) throw isDirectoryError(target);
  for (let attempt = 1; ; attempt += 1) {
    try {
      // Каждая попытка читает путь заново: между попытками его мог доудалить или сменить другой.
      const now = lstatOrNull(target);
      if (now) removeEntry(target, now);
      return;
    } catch (error) {
      if (!RETRY_CODES.has(codeOf(error)) || attempt > maxRetries) throw error;
      sleepSync(retryDelay * attempt);
    }
  }
}

/**
 * Запись пути до вызова: lstat с `bigint` (номер файла NTFS — 64 бита, в `number` теряется).
 * Негодный путь — `null`: его отвергнет сам исходный `rmSync` своей канонической ошибкой.
 */
function entryOf(path) {
  try {
    return fs.lstatSync(toPath(path), { bigint: true, throwIfNoEntry: false }) ?? null;
  } catch {
    return null;
  }
}

/**
 * Та же запись диска, а не новая под тем же именем: том и номер файла. Время создания не годится —
 * Windows переносит его на файл, заново созданный под тем же именем (tunneling).
 */
function sameEntry(before, after) {
  return before !== null && after !== null && before.dev === after.dev && before.ino === after.ino;
}

/**
 * Обёртка над исходным `rmSync`: его проверки и ошибки остаются как есть, а то, что он молча
 * оставил, дочищает `removePath`. EISDIR на ссылке (#61020) — удаление самой ссылки.
 * Дочищается только та же запись, что была до вызова: путь, удалённый исходным вызовом и тут же
 * заново созданный другим процессом (pid-файл), не трогается.
 */
export function repairRmSync(original) {
  if (original[REPAIRED]) return original;
  const rmSync = function rmSync(path, options) {
    const before = entryOf(path);
    try {
      original(path, options);
    } catch (error) {
      const now = entryOf(path);
      if (codeOf(error) !== 'ERR_FS_EISDIR' || !now?.isSymbolicLink() || !sameEntry(before, now)) {
        throw error;
      }
      unlinkEntry(toPath(path));
      return;
    }
    // Исходный вызов уже проверил путь и ключи; та же запись осталась — значит, молча не удалил.
    if (sameEntry(before, entryOf(path))) removePath(path, { ...options, force: true });
  };
  Object.defineProperty(rmSync, REPAIRED, { value: original });
  return rmSync;
}

function leftAfter(remove, path) {
  try {
    remove(path);
  } catch {
    // Исключение тоже ответ: важно только, остался ли путь.
  }
  return lstatOrNull(path) !== null;
}

/**
 * Проба: настоящее удаление файла и каталога с «ü» и ссылки на каталог во временном каталоге,
 * чтение назад. `rmSync` подставляется тестом (сломанный Node на исправной машине иначе не
 * изобразить); уборка каталогов пробы — свой обход, не проверяемый `rmSync`.
 */
export function probeRmSync(options = {}) {
  const rm = options.rmSync ?? fs.rmSync;
  const tmp = options.tmp ?? tmpdir();
  const platform = options.platform ?? process.platform;
  const faults = [];
  const made = [];
  try {
    const wide = fs.mkdtempSync(join(tmp, `${PROBE_PREFIX}ü-`));
    made.push(wide);
    const file = join(wide, 'ü.txt');
    fs.writeFileSync(file, '');
    const tree = join(wide, 'ü-dir');
    fs.mkdirSync(tree);
    fs.writeFileSync(join(tree, 'f'), '');
    const fileLeft = leftAfter((p) => rm(p), file);
    const treeLeft = leftAfter((p) => rm(p, { recursive: true, force: true }), tree);
    if (fileLeft || treeLeft) faults.push('non-ascii');

    const plain = fs.mkdtempSync(join(tmp, PROBE_PREFIX));
    made.push(plain);
    const linkTarget = join(plain, 'target');
    fs.mkdirSync(linkTarget);
    fs.writeFileSync(join(linkTarget, 'kept'), '');
    const link = join(plain, 'link');
    let linked = true;
    try {
      // junction на Windows не требует прав разработчика, как и `dir`-ссылка на POSIX.
      fs.symlinkSync(linkTarget, link, platform === 'win32' ? 'junction' : 'dir');
    } catch {
      linked = false;
    }
    if (linked) {
      const linkLeft = leftAfter((p) => rm(p), link);
      const targetLost = !fs.existsSync(join(linkTarget, 'kept'));
      if (linkLeft || targetLost) faults.push('dir-link');
    }
  } catch (error) {
    return {
      state: 'unknown',
      node: process.version,
      faults,
      reason: error instanceof Error ? error.message : String(error),
    };
  } finally {
    for (const dir of made) {
      try {
        removePath(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {
        // Остаток пробы в temp не повод ронять процесс; следующий запуск заведёт свой.
      }
    }
  }
  return { state: faults.length > 0 ? 'broken' : 'healthy', node: process.version, faults };
}

/**
 * Решение по пробе для одного объекта `fs`: обёртка ставится только на сломанном Node.
 * `sync` — `syncBuiltinESMExports`; тест подаёт свой объект и счётчик.
 */
export function applyRmSyncRepair(target, probe, sync = syncBuiltinESMExports) {
  if (probe.state !== 'broken') return Object.freeze({ ...probe, patched: false });
  target.rmSync = repairRmSync(target.rmSync);
  sync();
  return Object.freeze({ ...probe, patched: target.rmSync[REPAIRED] !== undefined });
}

/**
 * Поставить починку в этот процесс (поток): одна проба, решение запоминается в `globalThis`,
 * повторный вызов (каждый setupFiles vitest в том же потоке) отдаёт его же без пробы.
 */
export function installRmSyncRepair() {
  const held = globalThis[VERDICT];
  if (held) return held;
  const verdict = applyRmSyncRepair(fs, probeRmSync());
  globalThis[VERDICT] = verdict;
  return verdict;
}

/** Вердикт пробы этого процесса; `undefined` — починка здесь не ставилась. */
export function rmSyncVerdict() {
  return globalThis[VERDICT];
}
