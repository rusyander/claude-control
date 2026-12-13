/**
 * Составные команды cmd `if` и `for`: тело — отдельная команда. В `if exist x rd /s /q .` голова
 * строки `if`, зарезервированное слово снимается, головой становится `exist`, и цель удаления не
 * видна; `for %i in (a) do rd /s /q .` и `for /f %i in ('git push') do …` так же. Здесь — тела,
 * которые обход перечитывает как отдельные строки cmd. Без регулярных выражений: модуль не в списке
 * P32. Лишнее тело — только лишний отказ (fail-closed), пропущенное — дыра в замке, поэтому границы
 * условия `if` не вычисляются, а перебираются: тело начинается через 1…5 слов после `if`
 * (`/i`, `not`, `exist X`, `defined X`, `errorlevel N`, `a==b`, `a EQU b`).
 */

/** Индексы слов, с которых может начаться тело `if` (слово 0 — сам `if`). */
const IF_FIRST = 2;
const IF_LAST = 6;

/** Снимает ведущие `open` и замыкающие `close`: слово из одних знаков уходит целиком. */
function strip(words: readonly string[], open: string, close: string): string[] {
  const out = [...words];
  while (out.length && [...(out[0] as string)].every((c) => c === open)) out.shift();
  if (out.length && (out[0] as string).startsWith(open)) out[0] = (out[0] as string).slice(1);
  while (out.length && [...(out[out.length - 1] as string)].every((c) => c === close)) out.pop();
  const last = out.length - 1;
  if (last >= 0 && (out[last] as string).endsWith(close)) {
    out[last] = (out[last] as string).slice(0, -1);
  }
  return out.filter((w) => w !== '');
}

function joined(words: readonly string[]): string[] {
  const text = words.join(' ').trim();
  return text === '' ? [] : [text];
}

/** Тело после условия: скобки сняты, `else` делит его на два. */
function branches(words: readonly string[]): string[] {
  const at = words.findIndex((w) => w.toLowerCase() === 'else');
  const parts = at < 0 ? [words] : [words.slice(0, at), words.slice(at + 1)];
  return parts.flatMap((part) => joined(strip(part, '(', ')')));
}

function ifBodies(words: readonly string[]): string[] {
  const out: string[] = [];
  for (let start = IF_FIRST; start <= IF_LAST && start < words.length; start++) {
    out.push(...branches(words.slice(start)));
  }
  return out;
}

/** Набор `for /f`: скобки и кавычки команды (`'…'`, обратные) сняты. */
function setCommand(words: readonly string[]): string[] {
  const inner = strip(strip(words, '(', ')'), "'", "'");
  return joined(strip(inner, '`', '`'));
}

function forBodies(words: readonly string[]): string[] {
  const lower = words.map((w) => w.toLowerCase());
  const doAt = lower.indexOf('do');
  if (doAt < 0) return [];
  const out = branches(words.slice(doAt + 1));
  if (lower.includes('/f')) {
    const inAt = lower.indexOf('in');
    if (inAt >= 0 && inAt < doAt) out.push(...setCommand(words.slice(inAt + 1, doAt)));
  }
  return out;
}

/** Строки cmd, которые исполнят `if`/`for` со словами `words`; для другой головы — пусто. */
export function cmdCompoundBodies(words: readonly string[]): string[] {
  const head = (words[0] ?? '').toLowerCase();
  if (head === 'if') return ifBodies(words);
  if (head === 'for') return forBodies(words);
  return [];
}
