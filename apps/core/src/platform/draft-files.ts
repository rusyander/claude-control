import { lstatSync, realpathSync, rmSync, rmdirSync, statSync, unlinkSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import type { Fact } from '@agentdeck/contracts/core/facts';
import { currentOs } from './os-kind.ts';
import { readBytesSync } from './safe-io/files.ts';
import { writeFileAtomic } from './safe-io/atomic-write.ts';

function leavesRoot(from: string, to: string): boolean {
  const rel = relative(from, to);
  return rel === '..' || rel.startsWith(`..\\`) || rel.startsWith('../') || isAbsolute(rel);
}

/**
 * Путь внутри копии, и только внутри (F-01): делегат сам кладёт в копию ссылки и соединения
 * каталогов, а откат и основа передачи пишут и удаляют по этим путям. Лексически путь не выходит
 * за `dir`, а самый глубокий существующий предок (с развёрнутыми ссылками) лежит под настоящим
 * `dir` — иначе запись шла бы по соединению в чужой каталог. Отказ — исключение с именем пути.
 */
function insideCopy(dir: string, path: string, parentOnly = false): string {
  const root = resolve(dir);
  const full = resolve(root, path);
  const escapes = leavesRoot;
  if (full === root || escapes(root, full)) {
    throw new Error(`draft file ${path} is outside the copy`);
  }
  let probe = parentOnly ? dirname(full) : full;
  for (;;) {
    try {
      lstatSync(probe);
      break;
    } catch {
      const up = dirname(probe);
      if (up === probe) break;
      probe = up;
    }
  }
  let real: string;
  try {
    real = realpathSync(probe);
  } catch (error) {
    throw new Error(`draft file ${path} not resolvable: ${(error as Error).message}`, {
      cause: error,
    });
  }
  if (escapes(realpathSync(root), real)) {
    throw new Error(`draft file ${path} leads outside the copy through a link`);
  }
  return full;
}

/**
 * Файлы копии единицы, которые трогают основа шага передачи и откат черновика делегата (этап 18,
 * P228): чтение — факт («нет» — только когда файла нет, любой отказ — `unknown`), запись и удаление
 * — по пути внутри копии. Диск — только здесь (09: файловые операции — в платформе).
 */

/** Висячая ссылка на конце пути: сама есть, цели нет — файла в копии для чтения нет (F-326). */
function danglingLeaf(dir: string, path: string): boolean {
  const root = resolve(dir);
  const full = resolve(root, path);
  if (full === root || leavesRoot(root, full)) return false;
  try {
    return (
      lstatSync(full, { throwIfNoEntry: false })?.isSymbolicLink() === true &&
      statSync(full, { throwIfNoEntry: false }) === undefined
    );
  } catch {
    return false;
  }
}

/** Содержимое файла копии; путь относительный к `dir`. */
export function readDraftFile(dir: string, path: string): Fact<Buffer> {
  if (danglingLeaf(dir, path)) return { absent: true };
  try {
    return readBytesSync(insideCopy(dir, path));
  } catch (error) {
    return { unknown: (error as Error).message };
  }
}

/**
 * Первая ссылка на пути (F-06/F-09/F-10): каталог-предок или сам конец пути — symlink, а на Windows и
 * точка соединения (Node отвечает на неё `isSymbolicLink`). Ответ — путь самой ссылки от `dir`, прямые
 * слеши; ссылок нет — `null`. Git ходит сквозь соединение каталогов как сквозь каталог, поэтому путь
 * `docs/a.md` под ссылкой `docs` для него — файл копии, а для диска — файл чужого дерева.
 */
export function linkEntryOf(dir: string, path: string): string | null {
  const parts = path
    .replaceAll('\\', '/')
    .split('/')
    .filter((p) => p !== '' && p !== '.');
  if (parts.includes('..')) return null;
  let at = resolve(dir);
  const seen: string[] = [];
  for (const part of parts) {
    at = join(at, part);
    seen.push(part);
    try {
      const stats = lstatSync(at, { throwIfNoEntry: false });
      if (!stats) return null;
      if (stats.isSymbolicLink()) return seen.join('/');
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Снять ссылку копии саму, не заходя в цель: Windows — `rmdir` (каталог-ссылка и соединение), иначе
 * `unlink`. Рекурсивное удаление прошло бы сквозь ссылку в чужое дерево. Не ссылка — отказ.
 */
function removeLinkEntry(dir: string, entry: string): void {
  const full = insideCopy(dir, entry, true);
  const stats = lstatSync(full, { throwIfNoEntry: false });
  if (!stats) return;
  if (!stats.isSymbolicLink()) throw new Error(`draft file ${entry} is not a link`);
  if (currentOs() === 'win32') {
    try {
      rmdirSync(full);
      return;
    } catch {
      // файловая ссылка: `rmdir` её не снимает
    }
  }
  unlinkSync(full);
}

/**
 * Снять ссылки, что делегат оставил на путях `paths` (в копии они — вход ссылки, а git видит под ней
 * чужие файлы как файлы копии). Ответ — снятые входы, каждый один раз; сбой снятия — исключение с
 * именем входа, ничего снаружи не тронуто.
 */
export function removeLinkEntries(dir: string, paths: readonly string[]): string[] {
  const entries = new Set<string>();
  for (const path of paths) {
    const entry = linkEntryOf(dir, path);
    if (entry !== null) entries.add(entry);
  }
  for (const entry of entries) {
    try {
      removeLinkEntry(dir, entry);
    } catch (error) {
      throw new Error(`draft file ${entry} link not removed: ${(error as Error).message}`, {
        cause: error,
      });
    }
  }
  return [...entries];
}

/** Записать файл копии (каталоги создаются). */
export function writeDraftFile(dir: string, path: string, content: Uint8Array): void {
  writeFileAtomic(insideCopy(dir, path), content);
}

/**
 * Удалить файл копии; его нет — не ошибка. Занятый файл (EBUSY/EPERM: антивирус, проводник на
 * Windows) повторяется коротко; каталог по этому пути или иной отказ — ошибка с именем пути, а не
 * голый код системы.
 */
export function removeDraftFile(dir: string, path: string): void {
  try {
    // Сама ссылка на конце удаляется как ссылка (`rmSync` её не разворачивает); проверяется
    // каталог над ней — через соединение предка удаление ушло бы в чужое дерево.
    rmSync(insideCopy(dir, path, true), { force: true, maxRetries: 3, retryDelay: 50 });
  } catch (error) {
    throw new Error(`draft file ${path} not removed: ${(error as Error).message}`, {
      cause: error,
    });
  }
}
