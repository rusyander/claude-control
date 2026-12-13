import { randomBytes } from 'node:crypto';
import {
  existsSync,
  readFileSync,
  writeFileSync,
  mkdirSync,
  chmodSync,
  closeSync,
  fsyncSync,
  openSync,
  renameSync,
  rmSync,
  statSync,
} from 'node:fs';
import { join } from 'node:path';
import { encryptSecret, decryptSecret } from './secret-crypto.ts';
import { keysError } from './errors.ts';
import type { KeyStore } from './keys.types.ts';

/**
 * Хранилище API-ключей провайдеров на уровне панели (Ф6a).
 *
 * БЕЗОПАСНОСТЬ ПРЕЖДЕ ВСЕГО. Ключи НИКОГДА не пишутся в чужие конфиги провайдеров
 * и НИКОГДА не логируются. На диске лежат только ЗАШИФРОВАННО — в файле
 * `agentdeck/provider-keys.enc` внутри appData панели. Наружу (в ответах
 * API) ключ отдаётся исключительно маскированным (`sk-…last4`) вместе со статусом.
 *
 * Шифрование переиспользует `secret-crypto.ts` (AES-256-GCM + scrypt). Парольная
 * фраза для него — машинно-локальный секрет, сгенерированный при первой записи и
 * сохранённый в отдельном файле `provider-keys.key` (права 0600, не входит ни в
 * бандл конфигурации, ни в снимок state.json, ни в резервные копии). Так файл
 * с ключами `.enc` сам по себе (например, при случайном копировании) бесполезен:
 * расшифровать его без ключевого файла нельзя, а открытого ключа он не содержит.
 *
 * FAIL-CLOSED на чтении: если `.enc` повреждён, а ключевой файл потерян/сменился
 * (расшифровка не сходится) — считаем хранилище пустым, а не роняем панель. Это
 * не раскрывает секретов и не мешает задать ключи заново.
 */

const KEYS_FILE = 'provider-keys.enc';
const MASTER_FILE = 'provider-keys.key';

/** Верхняя граница длины ключа — защита от абсурдного ввода (ключи короче). */
export const MAX_KEY_LENGTH = 8192;

/**
 * Машинно-локальная парольная фраза шифрования. При первом обращении генерируется
 * 256-битный случайный секрет и кладётся в `provider-keys.key` с правами 0600.
 * На последующих обращениях читается оттуда. На диск попадает только этот секрет
 * (не ключи), и он не выходит за пределы appData панели.
 */
function resolveMasterPassphrase(appDataDir: string): string {
  const path = join(appDataDir, MASTER_FILE);
  if (existsSync(path)) {
    const raw = readFileSync(path, 'utf8').trim();
    if (raw) return raw;
  }
  const secret = randomBytes(32).toString('hex');
  mkdirSync(appDataDir, { recursive: true });
  // Ключевой файл тоже сбрасывается на диск: без него `.enc` расшифровать нечем.
  writeFileDurable(path, secret);
  fsyncDirectory(appDataDir);
  // На части ОС mode из writeFileSync игнорируется существующим umask — дожимаем.
  try {
    chmodSync(path, 0o600);
  } catch {
    // Права не критичны для работы (Windows их не так трактует); не падаем.
  }
  return secret;
}

/**
 * Прочитать и расшифровать всё хранилище ключей. Нет файла → пусто. Повреждён/не
 * расшифровывается (потерян ключевой файл) → пусто (fail-closed, без падения).
 */
export function readKeyStore(appDataDir: string): KeyStore {
  const path = join(appDataDir, KEYS_FILE);
  if (!existsSync(path)) return {};
  try {
    const blob = readFileSync(path);
    const json = decryptSecret(blob, resolveMasterPassphrase(appDataDir));
    const parsed = JSON.parse(json) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const store: KeyStore = {};
    for (const [id, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value === 'string' && value) store[id] = value;
    }
    return store;
  } catch {
    // Битый файл или чужой/утраченный ключ шифрования — трактуем как пустое
    // хранилище: секретов не раскрываем, работу панели не ломаем.
    return {};
  }
}

/**
 * Зашифровать и записать всё хранилище ключей.
 *
 * Запись АТОМАРНАЯ (временный файл рядом + rename): файл читается целиком и
 * fail-closed на повреждении, поэтому оборванная запись (падение/выключение
 * посреди `writeFileSync`) молча обнулила бы ВСЕ сохранённые ключи. Права 0600
 * ставятся ещё на временном файле — чтобы секрет ни мгновения не лежал открытым
 * для группы/остальных. Windows режимы posix игнорирует, там защита — ACL каталога.
 */
function writeKeyStore(appDataDir: string, store: KeyStore): void {
  const path = join(appDataDir, KEYS_FILE);
  mkdirSync(appDataDir, { recursive: true });
  const blob = encryptSecret(JSON.stringify(store), resolveMasterPassphrase(appDataDir));

  const tmp = `${path}.tmp-${process.pid}`;
  try {
    writeFileDurable(tmp, blob);
    try {
      chmodSync(tmp, 0o600);
    } catch {
      // см. resolveMasterPassphrase — права best-effort.
    }
    renameSync(tmp, path);
  } catch (error) {
    rmSync(tmp, { force: true });
    throw error;
  }
  fsyncDirectory(appDataDir);
}

/**
 * Коды «том не умеет fsync» (часть сетевых и FUSE-томов): запись возможна, гарантии долговечности
 * нет — её не роняем. `EIO` и прочее — настоящий сбой диска, он выходит наружу.
 */
const FSYNC_UNSUPPORTED = new Set(['EINVAL', 'ENOTSUP', 'ENOSYS']);

function fsyncTolerant(fd: number): void {
  try {
    fsyncSync(fd);
  } catch (error) {
    if (!FSYNC_UNSUPPORTED.has((error as NodeJS.ErrnoException).code ?? '')) throw error;
  }
}

/**
 * Файл с правами 0600, чьи данные сброшены на диск (fsync) до закрытия. Без этого жёсткое
 * выключение после переименования оставляло файл полного размера из нулей: `readKeyStore` на
 * нём молча отдаёт `{}`, и пропадают все сохранённые ключи. Своя копия, а не `safe-io` панели:
 * пакет не импортирует `apps/server`.
 */
function writeFileDurable(path: string, data: string | Buffer): void {
  const fd = openSync(path, 'w', 0o600);
  try {
    writeFileSync(fd, data);
    fsyncTolerant(fd);
  } finally {
    closeSync(fd);
  }
}

/** fsync каталога после переименования; на Windows каталог как файл не открыть — там журнал NTFS. */
function fsyncDirectory(dir: string): void {
  if (process.platform === 'win32') return;
  const fd = openSync(dir, 'r');
  try {
    fsyncTolerant(fd);
  } finally {
    closeSync(fd);
  }
}

/** Сохранённый в панели ключ провайдера (расшифрованный) или `undefined`. */
export function getStoredKey(appDataDir: string, providerId: string): string | undefined {
  return readKeyStore(appDataDir)[providerId];
}

/** Есть ли сохранённый в панели ключ провайдера (без раскрытия значения). */
export function hasStoredKey(appDataDir: string, providerId: string): boolean {
  return Boolean(readKeyStore(appDataDir)[providerId]);
}

/**
 * Сохранить ключ провайдера (зашифровано). Пустое значение — удаление. Возвращает
 * `false`, если ключ пуст или превышает предел длины (в файл не пишем).
 */
export function setStoredKey(appDataDir: string, providerId: string, key: string): boolean {
  const trimmed = key.trim();
  if (!trimmed) {
    clearStoredKey(appDataDir, providerId);
    return true;
  }
  if (trimmed.length > MAX_KEY_LENGTH) return false;
  const store = readKeyStore(appDataDir);
  store[providerId] = trimmed;
  writeKeyStore(appDataDir, store);
  return true;
}

/** Удалить сохранённый ключ провайдера. Отсутствие ключа — не ошибка. */
export function clearStoredKey(appDataDir: string, providerId: string): void {
  const store = readKeyStore(appDataDir);
  if (!(providerId in store)) return;
  delete store[providerId];
  writeKeyStore(appDataDir, store);
}

/**
 * Маска ключа для показа в интерфейсе: первые символы + `…` + последние 4
 * (`sk-…1a2b`). Полный ключ наружу НИКОГДА не отдаётся. Короткие значения
 * маскируются сильнее, чтобы не раскрыть почти весь ключ.
 */
export function maskKey(key: string): string {
  const k = key.trim();
  if (!k) return '';
  if (k.length <= 8) return `…${k.slice(-2)}`;
  return `${k.slice(0, 3)}…${k.slice(-4)}`;
}

/**
 * СТРОГОЕ чтение наличия ключа — для ядра и хоста переходов, которые не вправе спутать
 * «ключа нет» с «хранилище не прочитано» (P111: непрочитанное — `unknown`, не `absent`).
 *
 * Отличия от {@link readKeyStore}, и у каждого своя причина:
 * - нет файла ключей — `false` (ключа действительно нет);
 * - файл есть, а машинного секрета нет, расшифровка не сошлась, внутри мусор — БРОСАЕТ с
 *   кодом: снисходительное «пусто» здесь превратилось бы в «ключа нет — иди без него»;
 * - машинный секрет НЕ создаётся: чтение не пишет на диск, иначе потерянный секрет тихо
 *   подменился бы новым, и файл ключей навсегда стал бы нерасшифровываемым;
 * - значение наружу не отдаётся — только наличие: ядро ключей не держит (09, G5).
 */
export function readKeyPresence(appDataDir: string, storeId: string): boolean {
  const path = join(appDataDir, KEYS_FILE);
  if (!existsSync(path)) return false;
  const value = readStrictStore(appDataDir, path)[storeId];
  return typeof value === 'string' && value !== '';
}

/**
 * Значение ключа СТРОГО — для хоста переходов, который подставляет ключ в запрос к вендору.
 * Нет файла или записи — `undefined`; непрочитанное хранилище — бросает с кодом (см. выше).
 */
export function readKeyStrict(appDataDir: string, storeId: string): string | undefined {
  const path = join(appDataDir, KEYS_FILE);
  if (!existsSync(path)) return undefined;
  const value = readStrictStore(appDataDir, path)[storeId];
  return typeof value === 'string' && value !== '' ? value : undefined;
}

/**
 * Отпечаток хранилища на диске — файл ключей и машинный секрет: личность, размер, время правки и
 * смены (ns); нет файла — прочерк на его месте. Запись хранилища идёт через новый файл
 * (`writeKeyStore` → rename), поэтому другие байты — другой отпечаток. Нужен читателю, которому
 * расшифровка на каждом обращении дорога (scrypt — десятки мс синхронно): он сверяет отпечаток.
 * Значений не читает и не отдаёт.
 */
export function keyStoreStamp(appDataDir: string): string {
  return [KEYS_FILE, MASTER_FILE]
    .map((name) => {
      const s = statSync(join(appDataDir, name), { bigint: true, throwIfNoEntry: false });
      return s ? `${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}` : '-';
    })
    .join('|');
}

function readStrictStore(appDataDir: string, path: string): Record<string, unknown> {
  const masterPath = join(appDataDir, MASTER_FILE);
  if (!existsSync(masterPath)) {
    throw keysError('master-missing', 'key store present, machine secret missing');
  }
  const passphrase = readFileSync(masterPath, 'utf8').trim();
  if (!passphrase) throw keysError('master-missing', 'machine secret file is empty');
  const json = decryptSecret(readFileSync(path), passphrase);
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    throw keysError('store-garbage', 'decrypted key store is not JSON');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw keysError('store-garbage', 'decrypted key store is not an object');
  }
  return parsed as Record<string, unknown>;
}
