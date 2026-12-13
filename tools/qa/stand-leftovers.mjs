/**
 * Метка хозяина одноразового каталога проверки и уборка каталогов, чей хозяин умер.
 *
 * Зачем. Стенд (`startStand`) и песочница проверки (`junit-run`) удаляют свой каталог сами — в
 * `stop()`, в `finally`, в обработчике `exit`. Но на Windows снятие по таймауту (`junit-run`,
 * предел `tests-cli run`) — это TerminateProcess: ни `finally`, ни `exit` не исполняются, и каталог
 * оставался в temp учётной записи навсегда (403 каталога `cc-*` к 18.11, последние — 17.11).
 * Удалить его может только кто-то снаружи: снявший процесс или следующий стенд. Для этого каталог
 * несёт метку `.stand-owner.json` с номером процесса-хозяина; каталог с меткой, чей хозяин не
 * жив, ничей — его процессы ядра снимаются по записям под ним, затем он удаляется.
 *
 * Только каталоги `cc-*` с меткой: чужие и старые (без метки) не трогаются никогда. Живой хозяин —
 * каталог не трогается, даже если номер занял другой процесс (тогда уберёт следующий проход).
 */
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { killProcessTree } from '../../apps/server/src/lib/kill-tree.mjs';

export const OWNER_FILE = '.stand-owner.json';
const PREFIX = 'cc-';

function readMark(root) {
  try {
    return JSON.parse(readFileSync(join(root, OWNER_FILE), 'utf8'));
  } catch {
    return undefined;
  }
}

function writeMark(root, mark) {
  writeFileSync(join(root, OWNER_FILE), `${JSON.stringify(mark)}\n`, 'utf8');
}

/** Пометить каталог: хозяин — процесс `pid` (по умолчанию этот). */
export function markOwner(root, pid = process.pid) {
  writeMark(root, { pid, at: new Date().toISOString(), procs: [] });
}

/**
 * Дописать в метку запущенный хозяином процесс (панель, фронт, ядро стенда) со временем запуска:
 * после TerminateProcess хозяина они живут сиротами, и уборка снимает их деревом со сверкой времени
 * создания (`killProcessTree` + `spawnedAt`) — номер, доставшийся чужому процессу, не тронется.
 */
export function noteChild(root, pid, spawnedAt) {
  const mark = readMark(root);
  if (!mark || !Number.isInteger(pid)) return;
  writeMark(root, { ...mark, procs: [...(mark.procs ?? []), { pid, spawnedAt }] });
}

/** Номер хозяина из метки или `undefined` (метки нет, она битая). */
export function ownerOf(root) {
  const pid = readMark(root)?.pid;
  return Number.isInteger(pid) && pid > 0 ? pid : undefined;
}

/** Процессы, записанные хозяином (`noteChild`). */
export function childrenOf(root) {
  const procs = readMark(root)?.procs;
  return Array.isArray(procs)
    ? procs.filter((p) => Number.isInteger(p?.pid) && Number.isFinite(p?.spawnedAt))
    : [];
}

/**
 * Удалить помеченный каталог так, чтобы метка ушла последней: сначала всё, кроме неё, затем сам
 * каталог. Удаление, сорвавшееся на занятом файле, оставляет метку — следующий проход узнаёт
 * каталог и доделает. Бросает ошибку последнего шага, как `rmSync`.
 */
export function removeOwned(root, { maxRetries = 5, retryDelay = 300 } = {}) {
  let names;
  try {
    names = readdirSync(root);
  } catch (error) {
    if (error?.code === 'ENOENT') return;
    throw error;
  }
  for (const name of names) {
    if (name === OWNER_FILE) continue;
    rmSync(join(root, name), { recursive: true, force: true, maxRetries, retryDelay });
  }
  rmSync(root, { recursive: true, force: true, maxRetries, retryDelay });
}

/** Жив ли процесс: сигнал 0 ничего не шлёт, только проверяет (EPERM — жив, но чужой). */
export function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

/**
 * Убрать каталоги `cc-*` с меткой под `bases`, чей хозяин не жив (и не этот процесс): сначала
 * записанные хозяином процессы (деревом, со сверкой времени запуска), затем `reap(root)` — процессы
 * ядра по записям под каталогом (иначе EBUSY), затем сам каталог. Удаление, которое не прошло, —
 * в `kept` с причиной, ничего не бросается: уборка не должна ронять проверку.
 */
export function sweepDeadOwners(
  bases,
  {
    reap = () => undefined,
    alive = pidAlive,
    kill = (pid, spawnedAt) => killProcessTree(pid, { spawnedAt }),
    self = process.pid,
    only,
  } = {},
) {
  const removed = [];
  const kept = [];
  for (const base of new Set(bases.filter(Boolean))) {
    let names;
    try {
      names = readdirSync(base);
    } catch {
      continue;
    }
    for (const name of names) {
      if (!name.startsWith(PREFIX)) continue;
      const root = join(base, name);
      const pid = ownerOf(root);
      if (pid === undefined || pid === self || (only !== undefined && pid !== only)) continue;
      if (alive(pid)) continue;
      try {
        for (const child of childrenOf(root)) kill(child.pid, child.spawnedAt);
        reap(root);
      } catch (error) {
        kept.push({ root, why: `reap: ${error instanceof Error ? error.message : String(error)}` });
        continue;
      }
      try {
        removeOwned(root);
      } catch (error) {
        kept.push({ root, why: error instanceof Error ? error.message : String(error) });
        continue;
      }
      if (existsSync(root)) kept.push({ root, why: 'still there after rm' });
      else removed.push(root);
    }
  }
  return { removed, kept };
}
