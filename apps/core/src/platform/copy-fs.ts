import {
  copyFileSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  statSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  type Stats,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, relative } from 'node:path';
import type { Fact } from '@agentdeck/contracts/core/facts';
import { currentOs, reasonOf, type OsKind } from './os-kind.ts';
import { longForm } from './paths.ts';
import { DEFAULT_RETRY, retryTransient } from './safe-io/retry.ts';

/**
 * Диск копии (04:97-98): обход свёрнутого каталога основной копии, перенос файла вместе с его
 * временем, чтение назад, настоящий путь копии. Ссылки не проходятся и не копируются: файл за
 * ссылкой лежит в основной копии, и запись «в копию» через неё правила бы оригинал (P04).
 */

/** Файлы под каталогом (пути от `root`, прямые слеши); запретные каталоги и ссылки не заходятся. */
export function listFilesUnder(root: string, dir: string, never: ReadonlySet<string>): string[] {
  const out: string[] = [];
  const walk = (rel: string): void => {
    let names: string[];
    try {
      names = readdirSync(join(root, rel));
    } catch {
      // Нечитаемый каталог — его файлов в плане нет; копия назовёт то, что не легло, по чтению назад.
      return;
    }
    for (const name of names) {
      const relPath = rel ? `${rel}/${name}` : name;
      const info = lstatSync(join(root, relPath), { throwIfNoEntry: false });
      if (!info || info.isSymbolicLink()) continue;
      if (info.isDirectory()) {
        if (!never.has(name)) walk(relPath);
      } else if (info.isFile()) {
        out.push(relPath);
      }
    }
  };
  walk(dir.replace(/\\/g, '/').replace(/\/+$/, ''));
  return out;
}

export type SourceKind =
  | { kind: 'file'; size: number }
  | { kind: 'link' }
  | { kind: 'other' }
  | { kind: 'absent' };

export function sourceKind(path: string): SourceKind {
  const info = lstatSync(longForm(path), { throwIfNoEntry: false });
  if (!info) return { kind: 'absent' };
  if (info.isSymbolicLink()) return { kind: 'link' };
  return info.isFile() ? { kind: 'file', size: info.size } : { kind: 'other' };
}

/**
 * Ссылка на пути назначения внутри копии (каталог-ссылка, junction, файл-ссылка): первый такой
 * сегмент от `root`, или `undefined`. `mkdirSync`/`copyFileSync` проходят ссылки насквозь, и
 * отслеживаемая ссылка на базе (`.claude` → `~/.ssh`) превратила бы перенос в запись вне копии.
 * Сегмент не читается — тоже ответ: писать туда вслепую нельзя.
 */
export function linkOnTheWay(root: string, rel: string): string | undefined {
  let at = '';
  for (const part of rel.replace(/\\/g, '/').split('/').filter(Boolean)) {
    at = at ? `${at}/${part}` : part;
    let info: Stats | undefined;
    try {
      // Без `longForm`: он раскрывает путь через realpath и прошёл бы сквозь ту самую ссылку.
      info = lstatSync(join(root, at), { throwIfNoEntry: false });
    } catch (error) {
      return `${at} (unread: ${reasonOf(error)})`;
    }
    if (!info) return undefined; // дальше всё создаст сам перенос — обычными каталогами
    if (info.isSymbolicLink()) return at;
  }
  return undefined;
}

/**
 * Перенос файла с временем оригинала: повторный перенос сразу после первого ничего не
 * переписывает. Ответ — прочитанный назад размер совпал; иначе причина.
 */
export function copyWithTimes(from: string, to: string): { ok: true } | { ok: false; why: string } {
  const src = longForm(from);
  const dst = longForm(to);
  try {
    const info = statSync(src);
    mkdirSync(dirname(dst), { recursive: true });
    retryTransient(() => copyFileSync(src, dst), DEFAULT_RETRY);
    utimesSync(dst, info.atime, info.mtime);
    const back = statSync(dst, { throwIfNoEntry: false });
    if (!back?.isFile()) return { ok: false, why: 'not read back after copy' };
    if (back.size !== info.size) return { ok: false, why: `size ${back.size} ≠ ${info.size}` };
    return { ok: true };
  } catch (error) {
    return { ok: false, why: reasonOf(error) };
  }
}

/**
 * Настоящий путь каталога в длинной форме (8.3 раскрыт): cwd сессии и ключ копии. CLI спрашивал
 * права на свой cwd, когда тот приходил короткой формой (F13).
 */
export function realDir(dir: string, os: OsKind = currentOs()): Fact<string> {
  // «Нет» — только по stat без исключения; ошибка самого realpath — неизвестность (P44).
  if (!statSync(longForm(dir, os), { throwIfNoEntry: false })) return { absent: true };
  try {
    return { value: longForm(realpathSync.native(longForm(dir, os)), os) };
  } catch (error) {
    return { unknown: reasonOf(error) };
  }
}

/** Два файла побайтно равны; любой не читается (нет, каталог, отказ) — не равны. */
export function sameFileBytes(a: string, b: string): boolean {
  try {
    return readFileSync(longForm(a)).equals(readFileSync(longForm(b)));
  } catch {
    return false;
  }
}

/**
 * Повторное зеркало (G20): файл назначения есть и не старее источника больше чем на секунду —
 * переписывать нечего (запас 1 с — точность времени файла у ФС разная). Не прочиталось — `false`:
 * переписать лишний раз безопаснее, чем оставить старое.
 */
export function notOlderThan(src: string, dst: string): boolean {
  try {
    const from = statSync(longForm(src), { throwIfNoEntry: false });
    const to = statSync(longForm(dst), { throwIfNoEntry: false });
    return from !== undefined && to?.isFile() === true && to.mtimeMs + 1000 >= from.mtimeMs;
  } catch {
    return false;
  }
}

export function fileExists(path: string): boolean {
  return statSync(longForm(path), { throwIfNoEntry: false })?.isFile() === true;
}

/**
 * Текст файла копии (манифест воркспейса для плана установки). Нет или не прочитался — `undefined`:
 * читатель плана считает это «членство не доказано», а не «член».
 */
export function readCopyText(path: string): string | undefined {
  try {
    const stats = statSync(longForm(path), { throwIfNoEntry: false });
    return stats?.isFile() ? readFileSync(longForm(path), 'utf8') : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Цель ссылки (файловой или каталожной) по самому пути ссылки, без захода в цель: у ссылки git хранит
 * путь цели, и дифф для судьи несёт его, а не текст файла, что лежит там, куда она ведёт (F-367).
 * Не ссылка, нет пути или не читается — `undefined`.
 */
export function readCopyLinkTarget(path: string): string | undefined {
  try {
    const at = linkSpelling(path, currentOs());
    return lstatSync(at, { throwIfNoEntry: false })?.isSymbolicLink()
      ? readlinkSync(at)
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Каталог окружения сборки копии (`node_modules`, `.venv`) — ссылкой в папку базы (прогон базы
 * итога и «красный до»): база выложена `worktree add` без установки, и её тесты иначе падали бы на
 * импорте, а не на своём утверждении. Ссылка, не копия: гигабайты зависимостей не дублируются, а
 * lock-файл базы и копии в задаче один (копию ставили от базы). Снимать — только `unlinkDirLink`:
 * рекурсивное удаление прошло бы сквозь ссылку в зависимости копии.
 */
export function linkDir(target: string, at: string, os: OsKind = currentOs()): Fact<true> {
  try {
    if (!statSync(longForm(target, os), { throwIfNoEntry: false })?.isDirectory())
      return { absent: true };
    if (lstatSync(longForm(at, os), { throwIfNoEntry: false })) return { unknown: `${at} exists` };
    symlinkSync(longForm(target, os), longForm(at, os), os === 'win32' ? 'junction' : 'dir');
    return { value: true };
  } catch (error) {
    return { unknown: reasonOf(error) };
  }
}

/**
 * Каталог окружения копии — настоящим каталогом базы, в нём ссылка на каждую запись (F6). pnpm 12
 * пишет состояние задач в `<корень>/node_modules/.pnpm-task-run-state-v1` и отказывается запускать
 * `pnpm -r` (`ERR_PNPM_UNSAFE_TASK_RUN_STATE_PATH`), когда сам `node_modules` — ссылка. Каталог-
 * запись (`.pnpm`, пакет, `@scope`, `.bin`) — ссылкой, файл (`.modules.yaml`) — копией; `skip` —
 * записи, которые прогон базы пишет сам (состояние pnpm копии): по ссылке они ушли бы в копию.
 * Запись, что ведёт в само дерево копии вне `node_modules` (член воркспейса: `b → packages/b`),
 * ведёт в тот же каталог `trees.base`: иначе тест базы импортировал бы код соседнего пакета с
 * финала. `links` — снять `unlinkDirLink` и при сбое на середине; `why` — почему каталог не собран.
 */
export function linkDirEntries(
  target: string,
  at: string,
  skip: (name: string) => boolean,
  trees?: { copy: string; base: string },
  os: OsKind = currentOs(),
): { links: string[]; absent?: true; why?: string } {
  const links: string[] = [];
  const copyReal = trees ? longForm(trees.copy, os) : undefined;
  /** Цель ссылки: член воркспейса копии → тот же путь базы, если он там есть; иначе как у копии. */
  const destination = (from: string): string => {
    const real = longForm(from, os);
    if (!trees || copyReal === undefined) return real;
    const rel = relative(copyReal, real);
    if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) return real;
    if (rel.split(/[\\/]/).includes('node_modules')) return real;
    const own = join(trees.base, rel);
    return statSync(longForm(own, os), { throwIfNoEntry: false })?.isDirectory()
      ? longForm(own, os)
      : real;
  };
  try {
    if (!statSync(longForm(target, os), { throwIfNoEntry: false })?.isDirectory())
      return { links, absent: true };
    if (lstatSync(longForm(at, os), { throwIfNoEntry: false }))
      return { links, why: `${at} exists` };
    mkdirSync(longForm(at, os));
    for (const name of readdirSync(longForm(target, os))) {
      if (skip(name)) continue;
      const from = join(target, name);
      const to = join(at, name);
      // Ссылка-запись (пакет pnpm → `.pnpm/…`) — по своей цели: каталог ссылкой, файл копией;
      // висячая ссылка у копии не работает и так — пропускается.
      const kind = statSync(longForm(from, os), { throwIfNoEntry: false });
      if (!kind) continue;
      if (kind.isDirectory()) {
        symlinkSync(destination(from), longForm(to, os), os === 'win32' ? 'junction' : 'dir');
        links.push(to);
      } else copyFileSync(longForm(from, os), longForm(to, os));
    }
    return { links };
  } catch (error) {
    return { links, why: reasonOf(error) };
  }
}

/** Снять ссылки `linkDir` / `linkDirEntries`; `false` — хоть одна ссылка осталась на месте. */
export function unlinkDirLinks(ats: readonly string[], os: OsKind = currentOs()): boolean {
  let clean = true;
  for (const at of ats) {
    unlinkDirLink(at, os);
    try {
      if (lstatSync(linkSpelling(at, os), { throwIfNoEntry: false })?.isSymbolicLink())
        clean = false;
    } catch {
      clean = false;
    }
  }
  return clean;
}

/**
 * Путь самой ссылки в длинной форме: `longForm` раскрывает realpath ВСЕГО пути, ссылку тоже, и
 * `lstat` смотрел бы на её цель — «не ссылка», снятия нет. Раскрывается только родитель.
 */
function linkSpelling(at: string, os: OsKind): string {
  return join(longForm(dirname(at), os), basename(at));
}

/** Снять ссылку `linkDir`, не заходя в цель; не ссылка — не трогается (`false`). */
export function unlinkDirLink(at: string, os: OsKind = currentOs()): boolean {
  try {
    const link = linkSpelling(at, os);
    if (!lstatSync(link, { throwIfNoEntry: false })?.isSymbolicLink()) return false;
    unlinkSync(link);
    return true;
  } catch {
    return false;
  }
}
