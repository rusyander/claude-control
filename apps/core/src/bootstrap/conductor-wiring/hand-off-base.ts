import { join } from 'node:path';
import { OWNERSHIP_FOLD_CASE } from '../../conductor/gates/index.ts';
import type { LiveTask } from '../../journal/resume.ts';
import { matchesGlob } from '../../lib/glob/glob.ts';
import {
  linkEntryOf,
  readDraftFile,
  removeDraftFile,
  writeDraftFile,
} from '../../platform/draft-files.ts';
import { pathKind, realExistingPrefix } from '../../platform/links.ts';
import { isInside } from '../../platform/paths.ts';

/**
 * Основа шага передачи куска, отданного делегату (этап 18, P228): копию делит идущий шаг-родитель,
 * поэтому дифф единицы к концу шага делегата — смесь правок родителя и делегата. Основа — файлы,
 * изменённые против базы единицы к старту дочернего шага (правки родителя на тот момент), с их
 * содержимым. Суд владения (L2) судит по ней только то, что делегат изменил вне путей передачи;
 * откат черновика возвращает такие файлы к содержимому основы, а не к базе единицы (иначе правка
 * родителя пропала бы вместе с правкой делегата).
 *
 * Основа живёт в памяти ядра, по задаче: перезапуск ядра посреди шага её стирает — тогда суд идёт по
 * путям всей единицы, как до передачи (честная потеря сужения, не отказ).
 */

/** Файл → его содержимое на старте; `null` — файла нет (родитель удалил). */
export type HandOffBase = ReadonlyMap<string, Buffer | null>;

/** Больше этого основа не снимается: суд идёт по путям единицы. */
const MAX_BASE_BYTES = 8 * 1024 * 1024;

const bases = new WeakMap<LiveTask, Map<string, HandOffBase>>();

/** Снять основу передачи, если её ещё нет; `false` — не снята (велика или файл не читается). */
export function noteHandOffBase(
  task: LiveTask,
  handOffId: string,
  dir: string,
  changed: readonly string[],
): boolean {
  const perTask = bases.get(task) ?? new Map<string, HandOffBase>();
  bases.set(task, perTask);
  if (perTask.has(handOffId)) return true;
  const files = new Map<string, Buffer | null>();
  let bytes = 0;
  for (const path of changed) {
    const read = readDraftFile(dir, path);
    if ('unknown' in read) return false;
    const content = 'value' in read ? read.value : null;
    bytes += content?.length ?? 0;
    if (bytes > MAX_BASE_BYTES) return false;
    files.set(path, content);
  }
  perTask.set(handOffId, files);
  return true;
}

export function handOffBaseOf(task: LiveTask, handOffId: string): HandOffBase | undefined {
  return bases.get(task)?.get(handOffId);
}

/**
 * Пути куска передачи — это имена файлов, а не шаблоны, пока такой файл есть (в копии, среди
 * изменённых или в основе): `src/[id].tsx` — файл маршрута, и класс символов `[id]` не должен
 * принять за него соседние `src/i.tsx` и `src/d.tsx` (F-15). Шаблон остаётся шаблоном, когда файла
 * с таким именем нет.
 */
export function pieceMatcher(
  dir: string,
  paths: readonly string[],
  known: Iterable<string>,
): (path: string) => boolean {
  const names = new Set(known);
  const norm = (p: string): string => {
    const slashed = p.replaceAll('\\', '/');
    return OWNERSHIP_FOLD_CASE ? slashed.toLowerCase() : slashed;
  };
  const literal = new Set(
    paths.filter((g) => names.has(g) || pathKind(join(dir, g)) === 'file').map(norm),
  );
  return (path) =>
    paths.some((g) =>
      literal.has(norm(g))
        ? norm(path) === norm(g)
        : matchesGlob(path.replaceAll('\\', '/'), g, OWNERSHIP_FOLD_CASE, 'rooted'),
    );
}

/**
 * Путь выходит из копии: сам путь или один из его каталогов — ссылка либо точка соединения,
 * оставленная делегатом (F-01, F-06). Запись и удаление по такому пути изменили бы файл вне копии:
 * git и `rm` разворачивают соединение на месте файла так же, как соединение на месте каталога. Не
 * разрешается или не читается — тоже «выходит».
 */
export function escapesCopy(dir: string, path: string): boolean {
  if (linkEntryOf(dir, path) !== null) return true;
  const root = realExistingPrefix(dir);
  const full = realExistingPrefix(join(dir, path));
  if (!('real' in root) || !('real' in full)) return true;
  return !isInside(root.real, full.real);
}

/** Файл теперь такой же, как на старте; нечитаемый файл или файл, которого основа не знает, — другой. */
function sameAsBase(dir: string, path: string, base: HandOffBase): boolean {
  const was = base.get(path);
  if (was === undefined) return false;
  const read = readDraftFile(dir, path);
  if ('unknown' in read) return false;
  const now = 'value' in read ? read.value : null;
  return now === null || was === null ? now === was : now.equals(was);
}

/** Файлы вне путей передачи, чьё содержимое теперь не такое, как на старте шага передачи. */
export function dirtyOutside(
  base: HandOffBase,
  dir: string,
  now: readonly string[],
  paths: readonly string[],
): string[] {
  const candidates = [...new Set([...now, ...base.keys()])];
  const inside = pieceMatcher(dir, paths, candidates);
  return candidates.filter((p) => !inside(p) && !sameAsBase(dir, p, base));
}

/**
 * Изменённые файлы для суда владения шага передачи: свои пути передачи — как есть, вне них — только
 * то, что изменилось с основы (правки родителя до старта не в счёт).
 */
export function narrowChanged(
  base: HandOffBase,
  dir: string,
  now: readonly string[],
  paths: readonly string[],
): string[] {
  const dirty = dirtyOutside(base, dir, now, paths);
  const inside = pieceMatcher(dir, paths, [...now, ...base.keys()]);
  return [...new Set([...now.filter(inside), ...dirty])];
}

/** Вернуть файл к содержимому основы: правка родителя восстановлена, удалённый им файл снова удалён. */
export function writeBackFromBase(base: HandOffBase, dir: string, path: string): void {
  const content = base.get(path);
  if (content === undefined || escapesCopy(dir, path)) return;
  if (content === null) removeDraftFile(dir, path);
  else writeDraftFile(dir, path, content);
}
