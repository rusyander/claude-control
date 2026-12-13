import { commandName } from './marks.ts';
import { cmdSwitch, colonOption } from './option-word.ts';

/**
 * Цели рекурсивного удаления и переноса (раунд 2 F-04): `rm -rf .`, `Remove-Item -Recurse *`,
 * `rd /s ..`, `mv . ../x`, `find . -delete` убирают и то, что лежит под целью, — закрытый каталог
 * тоже. Суд записи предка не считает (`rg x .` его не трогает); слова отсюда он судит и как предка:
 * цель — сам закрытый путь, его каталог-предок или маска на уровне, где закрытое имя лежит.
 * Список каталога с диска не читается. Перенос — только источники: место, куда ляжет источник,
 * судит `copy-landing.ts`.
 */

/** Ключи короткой связки GNU rm (`rm --help`): `-rf`, `-Rfv`; рекурсия — `r`/`R`. */
const RM_SHORT = 'fiIrRdv';

/** Головы Remove-Item (PowerShell и псевдонимы) и удаления cmd. */
const REMOVE_HEADS = new Set(['remove-item', 'ri', 'del', 'erase', 'rmdir', 'rd']);

/** Головы переноса: coreutils, PowerShell и псевдонимы, cmd. */
const MOVE_HEADS = new Set(['mv', 'move-item', 'mi', 'move']);

/** Действия `find`, которые удаляют найденное. */
const FIND_EXEC = new Set(['-exec', '-execdir', '-ok', '-okdir']);
const FIND_REMOVERS = new Set(['rm', 'rmdir', 'remove-item', 'unlink', 'shred']);

/** Имя опции PowerShell без значения через двоеточие, без регистра. */
function psName(word: string): string {
  return (colonOption(word)?.name ?? word).toLowerCase();
}

/** Сокращение параметра PowerShell (`-r`, `-Rec`, `-Recurse:$true`) от полного имени `full`. */
function psAbbrev(word: string, full: string): boolean {
  const name = psName(word);
  return name.length >= 2 && full.startsWith(name);
}

function rmRecursive(word: string): boolean {
  if (word === '--recursive' || psAbbrev(word, '-recurse')) return true;
  if (!word.startsWith('-') || word.startsWith('--') || word.length < 2) return false;
  const flags = [...word.slice(1)];
  return flags.every((c) => RM_SHORT.includes(c)) && flags.some((c) => c === 'r' || c === 'R');
}

function removeRecursive(word: string): boolean {
  return word.toLowerCase() === '/s' || psAbbrev(word, '-recurse');
}

/** Операнды после головы: без опций, ключей cmd и `--`. */
function operands(words: readonly string[], at: number, skipValueOf: readonly string[] = []) {
  const out: string[] = [];
  for (let k = at + 1; k < words.length; k++) {
    const w = words[k] as string;
    if (w === '' || w === '--' || cmdSwitch(w)) continue;
    if (w.startsWith('-')) {
      if (skipValueOf.some((full) => psAbbrev(w, full) || w === full)) k++;
      continue;
    }
    out.push(w);
  }
  return out;
}

/** Источники переноса: всё, кроме цели (`-t DIR`, `-Destination X` или последнего операнда). */
function moveSources(words: readonly string[], at: number): string[] {
  const rest = words.slice(at + 1);
  const named = rest.some(
    (w) =>
      w === '-t' ||
      w.startsWith('--target-directory') ||
      (w.startsWith('-') && w.length > 2 && psAbbrev(w, '-destination')),
  );
  const ops = operands(words, at, ['-t', '--target-directory', '-destination', '-S', '--suffix']);
  return named ? ops : ops.slice(0, -1);
}

/** Начальные каталоги `find` с удаляющим действием; пусто — `find` ничего не удаляет. */
function findRoots(words: readonly string[], at: number): string[] {
  const deletes = words.some(
    (w, k) =>
      w === '-delete' || (FIND_EXEC.has(w) && FIND_REMOVERS.has(commandName(words[k + 1] ?? ''))),
  );
  if (!deletes) return [];
  let k = at + 1;
  while (k < words.length && ['-H', '-L', '-P'].includes(words[k] as string)) k++;
  const roots: string[] = [];
  for (; k < words.length; k++) {
    const w = words[k] as string;
    if (w.startsWith('-') || w === '(' || w === '!' || w === ')') break;
    roots.push(w);
  }
  return roots.length > 0 ? roots : ['.'];
}

/** Слова, которые команда удаляет или переносит вместе со всем, что под ними. */
export function deleteTargets(head: string, words: readonly string[], at: number): string[] {
  const rest = words.slice(at + 1);
  if (head === 'rm' && rest.some(rmRecursive)) return operands(words, at);
  if (REMOVE_HEADS.has(head) && rest.some(removeRecursive)) return operands(words, at);
  if (MOVE_HEADS.has(head)) return moveSources(words, at);
  if (head === 'find') return findRoots(words, at);
  return [];
}
