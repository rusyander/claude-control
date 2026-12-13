import { lstatSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { currentOs, type OsKind } from './os-kind.ts';

/**
 * Одно написание пути на всё ядро (09 §path identity, P52, P22). Ключи журнала, копий и
 * проверок раньше расходились: `C:\Users\RUSYAN~1` и `C:\Users\rusyander`, `c:` и `C:`,
 * `/` и `\`, хвостовой разделитель, ссылка и её цель — один каталог, разные строки
 * (F13: 8.3 cwd → CLI спросил разрешения на свой же каталог, группа встала).
 *
 * Три уровня:
 * - `normaliseSpelling` — чистое написание без диска: разделители, `..`, буква диска,
 *   хвост, `\\?\`; на macOS — NFC;
 * - `longForm` — путь, как его знает диск: 8.3 раскрыты, ссылки и junction раскрыты,
 *   регистр с диска; несуществующий хвост дописан к самому глубокому существующему предку;
 * - `pathKey` / `samePath` — сравнение: регистр сворачивается там, где том к нему
 *   нечувствителен (проверяется на самом томе, а не угадывается по ОС).
 *
 * NFD↔NFC сворачивается только на macOS: APFS сравнивает имена без учёта нормализации,
 * а NTFS и ext4 хранят `й` из двух кодовых точек и из одной как два разных имени —
 * свернуть их там значило бы склеить два файла.
 */

/** Предел пути Win32 API без префикса `\\?\` (MAX_PATH, с завершающим нулём). */
export const MAX_PATH = 260;

function api(os: OsKind): typeof path.posix {
  return os === 'win32' ? path.win32 : path.posix;
}

/** Модуль путей ОС `os` — расчёт путей чужой ОС выше platform/ (личная память Claude, её тесты). */
export function pathFlavour(os: OsKind = currentOs()): typeof path.posix {
  return api(os);
}

/** `\\?\C:\…` → `C:\…`, `\\?\UNC\srv\share` → `\\srv\share`. */
export function stripLongPrefix(value: string): string {
  if (/^\\\\\?\\UNC\\/i.test(value)) return `\\\\${value.slice(8)}`;
  if (value.startsWith('\\\\?\\')) return value.slice(4);
  return value;
}

/**
 * Путь для вызова Win32 API в обход MAX_PATH: длиннее предела — с `\\?\` (UNC — с
 * `\\?\UNC\`), короче — как есть. На POSIX ничего не меняет. Node сам добавляет префикс
 * своим fs-вызовам; нужен он внешним инструментам и записи в файлы задач.
 */
export function forWin32Api(value: string, os: OsKind = currentOs()): string {
  if (os !== 'win32') return value;
  const plain = stripLongPrefix(value);
  if (plain.length < MAX_PATH) return plain;
  return plain.startsWith('\\\\') ? `\\\\?\\UNC\\${plain.slice(2)}` : `\\\\?\\${plain}`;
}

/** Написание без обращения к диску. */
export function normaliseSpelling(value: string, os: OsKind = currentOs()): string {
  const p = api(os);
  let spelled = os === 'win32' ? stripLongPrefix(value.replace(/\//g, '\\')) : value;
  // resolve убирает `.`/`..`, двойные разделители и хвостовой разделитель (кроме корня).
  spelled = p.resolve(spelled);
  if (os === 'win32')
    spelled = spelled.replace(/^([a-z]):/, (_, drive: string) => `${drive.toUpperCase()}:`);
  if (os === 'darwin') spelled = spelled.normalize('NFC');
  return spelled;
}

/**
 * Длинная форма с диска. Существующий префикс — `realpath.native` (раскрывает 8.3,
 * junction и symlink, отдаёт регистр с диска); не существующий хвост дописывается как
 * написан. Ни один предок не читается (нет прав, диска нет) — написание без диска.
 */
export function longForm(value: string, os: OsKind = currentOs()): string {
  return longFormBy(value, os, freshReads(os));
}

/** Чтения диска, из которых складывается ключ пути; без памяти — каждое заново. */
interface DiskReads {
  /** Длинная форма существующего пути; `undefined` — не прочитался (нет, нет прав, нет диска). */
  real(head: string): string | undefined;
  exists(value: string): boolean;
  folds(existing: string | undefined): boolean;
}

function freshReads(os: OsKind): DiskReads {
  return {
    real: (head) => {
      try {
        return normaliseSpelling(stripLongPrefix(realpathSync.native(head)), os);
      } catch {
        return undefined;
      }
    },
    exists: (value) => {
      try {
        lstatSync(value);
        return true;
      } catch {
        return false;
      }
    },
    folds: (existing) => foldsCaseAt(existing, os),
  };
}

function longFormBy(value: string, os: OsKind, reads: DiskReads): string {
  const p = api(os);
  const spelled = normaliseSpelling(value, os);
  const tail: string[] = [];
  let head = spelled;
  for (;;) {
    const real = reads.real(head);
    if (real !== undefined) return tail.length > 0 ? p.join(real, ...tail.reverse()) : real;
    const parent = p.dirname(head);
    if (parent === head) return spelled;
    tail.push(p.basename(head));
    head = parent;
  }
}

/** Самый глубокий существующий предок пути (или сам путь). */
function deepestExisting(value: string, os: OsKind, reads: DiskReads): string | undefined {
  const p = api(os);
  let head = value;
  for (;;) {
    if (reads.exists(head)) return head;
    const parent = p.dirname(head);
    if (parent === head) return undefined;
    head = parent;
  }
}

function toggledCase(value: string): string {
  let out = '';
  for (const char of value) {
    const lower = char.toLowerCase();
    out += char === lower ? char.toUpperCase() : lower;
  }
  return out;
}

/**
 * Нечувствителен ли том к регистру — по самому тому: тот же файл под переставленным
 * регистром даёт тот же `dev`+`ino`. Букв в пути нет или проверить нечем — ответ ОС по
 * умолчанию (Windows и macOS нечувствительны, Linux чувствителен).
 */
export function foldsCaseAt(existing: string | undefined, os: OsKind = currentOs()): boolean {
  const byOs = os !== 'linux';
  if (existing === undefined) return byOs;
  const swapped = toggledCase(existing);
  if (swapped === existing) return byOs;
  try {
    const a = lstatSync(existing, { bigint: true });
    try {
      const b = lstatSync(swapped, { bigint: true });
      return a.dev === b.dev && a.ino === b.ino;
    } catch {
      return false;
    }
  } catch {
    return byOs;
  }
}

/** Ключ сравнения путей: длинная форма, регистр свёрнут там, где его не различает том. */
export function pathKey(value: string, os: OsKind = currentOs()): string {
  return pathKeyBy(value, os, freshReads(os));
}

function pathKeyBy(value: string, os: OsKind, reads: DiskReads): string {
  const long = longFormBy(value, os, reads);
  const fold = reads.folds(deepestExisting(long, os, reads));
  return fold ? long.toLowerCase() : long;
}

/**
 * `pathKey` на время ОДНОГО синхронного решения: каждое чтение диска (длинная форма, наличие,
 * регистр тома) делается раз на путь. Проверка слов команды считала ключ каждого слова × каждой
 * базы заново — у слов `<копия>/<слово>` общий предок, и его realpath, lstat и проба регистра
 * повторялись на каждое слово (~6 обращений к диску на слово; ts-s-01f: 5 с из 90 цикла событий
 * ядра, команда с длинным текстом коммита — секунды). Ключник не переживает решение: между
 * решениями диск меняется, разрешение судит по нему сейчас.
 */
export function createPathKeyer(os: OsKind = currentOs()): (value: string) => string {
  const fresh = freshReads(os);
  const real = new Map<string, string | undefined>();
  const exists = new Map<string, boolean>();
  const folds = new Map<string, boolean>();
  const reads: DiskReads = {
    real: (head) => {
      if (!real.has(head)) real.set(head, fresh.real(head));
      return real.get(head);
    },
    exists: (value) => {
      let known = exists.get(value);
      if (known === undefined) exists.set(value, (known = fresh.exists(value)));
      return known;
    },
    folds: (existing) => {
      if (existing === undefined) return fresh.folds(existing);
      let known = folds.get(existing);
      if (known === undefined) folds.set(existing, (known = fresh.folds(existing)));
      return known;
    },
  };
  return (value) => pathKeyBy(value, os, reads);
}

/** Один и тот же путь для этой машины (P52). */
export function samePath(a: string, b: string, os: OsKind = currentOs()): boolean {
  return pathKey(a, os) === pathKey(b, os);
}

/** `child` лежит внутри `parent` (или совпадает с ним) — по ключам, не по строкам. */
export function isInside(parent: string, child: string, os: OsKind = currentOs()): boolean {
  return isInsideKey(pathKey(parent, os), pathKey(child, os), os);
}

/**
 * `isInside` по готовым ключам `pathKey`: когда один путь сверяется со многими, ключ каждого
 * считается один раз на вызов (ts-s-01e: проверка слов команды пересчитывала ключи путей
 * платформы на каждое слово — 8 с из 90 цикла событий ядра). Между вызовами ключи не хранятся:
 * диск меняется, разрешение судит по нему сейчас.
 */
export function isInsideKey(
  parentKey: string,
  childKey: string,
  os: OsKind = currentOs(),
): boolean {
  const p = api(os);
  const rel = p.relative(parentKey, childKey);
  // Выход наружу — первый СЕГМЕНТ `..`, а не префикс строки: `..foo` — имя внутри (F-44).
  const first = rel.split(p.sep)[0];
  return rel === '' || (first !== '..' && !p.isAbsolute(rel));
}

/**
 * Первый сегмент `childKey` под `parentKey` (оба — ключи `pathKey`): папка проекта под хранилищем
 * разговоров CLI. Тот же путь или путь не внутри — пустая строка.
 */
export function firstSegmentUnder(
  parentKey: string,
  childKey: string,
  os: OsKind = currentOs(),
): string {
  if (!isInsideKey(parentKey, childKey, os)) return '';
  const p = api(os);
  return p.relative(parentKey, childKey).split(p.sep)[0] ?? '';
}

/** Путь абсолютный по правилам ОС `os` (P51: вкус пути знает только платформа). */
export function isAbsolutePath(value: string, os: OsKind = currentOs()): boolean {
  return api(os).isAbsolute(value);
}

/**
 * Слово из строки, которую исполнит PowerShell, — таким, каким его путь увидит сам PowerShell на ОС
 * `os`. Вне Windows его файловый провайдер считает `\` разделителем (замер PowerShell 7.4 в Linux:
 * `\` — это `/`, `Remove-Item -Recurse -Force \tmp\x` стирает `/tmp/x`), а пути ядро судит API этой ОС,
 * где `\` — обычная буква имени. На Windows слово не меняется.
 */
export function powershellPathWord(word: string, os: OsKind = currentOs()): string {
  return os === 'win32' ? word : word.replaceAll('\\', '/');
}

/** Разделитель списка путей в PATH (`;` на Windows, `:` иначе) — ядро не берёт `path.delimiter` само (P51). */
export function pathListDelimiter(os: OsKind = currentOs()): string {
  return api(os).delimiter;
}

/** Склейка пути по правилам ОС — чтобы ядро не трогало `path.sep` само (P51). */
export function joinPath(os: OsKind, ...parts: string[]): string {
  return api(os).join(...parts);
}

/**
 * Корень проекта закреплённого репозитория: вершина git + подпапка, которую назвал человек
 * (`task.created.repos[].subPath`). Нет подпапки — проект в вершине или журнал старше поля.
 */
export function projectRootOf(
  repo: { path: string; subPath?: string | undefined },
  os: OsKind = currentOs(),
): string {
  return repo.subPath ? joinPath(os, repo.path, ...repo.subPath.split('/')) : repo.path;
}
