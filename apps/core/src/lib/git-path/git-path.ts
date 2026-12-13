/**
 * C-кавычки путей git: имя с TAB, переводом строки, кавычкой, обратной чертой или управляющим
 * знаком git печатает как `"src/conf\tig.ts"` в заголовках диффа и построчных списках имён — и при
 * `core.quotepath=false` (он снимает кавычки только с не-ASCII). Область шага и все сверки идут по
 * сырому имени (`-z`), поэтому разбор текста git раскрывает кавычки точно, а наши заголовки
 * ставят их тем же способом (имя из заголовка читается обратно без потерь).
 */

const ESCAPES: Readonly<Record<string, number>> = {
  a: 7,
  b: 8,
  f: 12,
  n: 10,
  r: 13,
  t: 9,
  v: 11,
  '"': 34,
  '\\': 92,
};

const SHORT: Readonly<Record<number, string>> = {
  7: 'a',
  8: 'b',
  9: 't',
  10: 'n',
  11: 'v',
  12: 'f',
  13: 'r',
  34: '"',
  92: '\\',
};

/**
 * Имя в кавычках git (`"…"`, не короче двух знаков) — раскрыто; иное — как есть. Тело читается по
 * кодовым точкам, не по единицам UTF-16: знак вне BMP (эмодзи, CJK ext-B) — суррогатная пара, и
 * кодирование половинок по отдельности дало бы U+FFFD (F-02). Искажённый ввод читается одинаково:
 * неполная восьмеричная запись и неизвестное экранирование — сам знак после черты, обратная черта в
 * конце тела — она сама (F-324, F-325).
 */
export function unquoteGitPath(raw: string): string {
  if (raw.length < 2 || !raw.startsWith('"') || !raw.endsWith('"')) return raw;
  const bytes: number[] = [];
  const body = raw.slice(1, -1);
  const push = (ch: string): void => {
    for (const byte of Buffer.from(ch, 'utf8')) bytes.push(byte);
  };
  const charAt = (i: number): string => String.fromCodePoint(body.codePointAt(i)!);
  let i = 0;
  while (i < body.length) {
    const ch = charAt(i);
    i += ch.length;
    if (ch !== '\\') {
      push(ch);
      continue;
    }
    const octal = /^[0-3][0-7]{2}/.exec(body.slice(i, i + 3));
    if (octal) {
      bytes.push(Number.parseInt(octal[0], 8));
      i += 3;
    } else if (i >= body.length) {
      bytes.push(92);
    } else {
      const next = charAt(i);
      i += next.length;
      const code = ESCAPES[next];
      if (code === undefined) push(next);
      else bytes.push(code);
    }
  }
  return Buffer.from(bytes).toString('utf8');
}

/** Имя, как его печатает git при `core.quotepath=false`: не-ASCII сырое, остальное требующее — в кавычках. */
export function quoteGitPath(path: string): string {
  // eslint-disable-next-line no-control-regex -- управляющие знаки и есть предмет проверки
  if (!/[\u0000-\u001f"\\\u007f]/.test(path)) return path;
  let out = '"';
  for (const ch of path) {
    const code = ch.codePointAt(0)!;
    const short = SHORT[code];
    if (short !== undefined) out += `\\${short}`;
    else if (code < 0x20 || code === 0x7f) out += `\\${code.toString(8).padStart(3, '0')}`;
    else out += ch;
  }
  return `${out}"`;
}
