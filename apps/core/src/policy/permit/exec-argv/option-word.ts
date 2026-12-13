/**
 * Форма слова-опции без регулярных выражений (P32: в модулях решений нет `/…/`): имя опции и
 * значение, записанное в том же слове. Только машинный синтаксис argv, не проза.
 */

function isAsciiLetter(c: string): boolean {
  return (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z');
}

function isNameChar(c: string): boolean {
  return isAsciiLetter(c) || (c >= '0' && c <= '9') || c === '_' || c === '-';
}

function hasSpace(text: string): boolean {
  return [...text].some((c) => c.trim() === '');
}

/** `--x=v` / `-x=v`: имя до `=` (без пробелов) и значение; `null` — не та форма. */
export function equalsOption(word: string): { name: string; value: string } | null {
  if (!word.startsWith('-')) return null;
  const at = word.indexOf('=');
  if (at < 0) return null;
  const name = word.slice(0, at);
  const dashes = name.startsWith('--') ? 2 : 1;
  if (name.length <= dashes || hasSpace(name)) return null;
  return { name, value: word.slice(at + 1) };
}

/** `-Name:v` (PowerShell): имя — буква, потом буквы, цифры, `_`, `-`; значение непустое. */
export function colonOption(word: string): { name: string; value: string } | null {
  if (word[0] !== '-' || !isAsciiLetter(word[1] ?? '')) return null;
  const at = word.indexOf(':');
  if (at < 0 || at === word.length - 1) return null;
  const name = word.slice(0, at);
  if (![...name.slice(2)].every(isNameChar)) return null;
  return { name, value: word.slice(at + 1) };
}

/** `-xVALUE`: короткая опция-буква со значением вплотную; `--…` — не она. */
export function attachedShort(word: string): { name: string; value: string } | null {
  if (word[0] !== '-' || word[1] === '-' || !isAsciiLetter(word[1] ?? '') || word.length < 3) {
    return null;
  }
  return { name: word.slice(0, 2), value: word.slice(2) };
}

/** Ключ cmd: `/E`, `/XD`, `/MIR:x` — буквы после `/`, дальше только `:значение`. */
export function cmdSwitch(word: string): boolean {
  if (word[0] !== '/') return false;
  const at = word.indexOf(':');
  const name = at < 0 ? word.slice(1) : word.slice(1, at);
  return name.length > 0 && [...name].every(isAsciiLetter);
}

/** Путь без хвостовых `/` и `\`. */
export function trimSlashes(text: string): string {
  let end = text.length;
  while (end > 0 && (text[end - 1] === '/' || text[end - 1] === '\\')) end--;
  return text.slice(0, end);
}

/** Последний сегмент пути по `/` и `\`. */
export function lastSegment(text: string): string {
  return text.slice(Math.max(text.lastIndexOf('/'), text.lastIndexOf('\\')) + 1);
}
