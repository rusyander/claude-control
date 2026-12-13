import { parseYaml } from '../yaml-lite.ts';
import { extOf, stripBom } from './common.ts';

/**
 * Каталог перевода → плоские ключи (`a.b.c`) и значения. Форматы: JSON, YAML (блочный, без якорей),
 * модуль TS/JS с литералом объекта (`export const en = {…}`, `export default {…}`,
 * `module.exports = {…}`). Значение не литерал строки (выражение, вызов) — `null`: ключ есть,
 * подстановки не судятся. Разворот (`...base`) делает каталог неполным: отсутствие ключа в нём не
 * находка. Не разобрался — исключение с причиной: «каталог не собирается».
 */

export interface Catalog {
  entries: Map<string, string | null>;
  /** В литерале есть разворот или вычисляемый ключ: набор ключей не полон. */
  partial: boolean;
}

export const CATALOG_EXTS: ReadonlySet<string> = new Set([
  'json',
  'yaml',
  'yml',
  'ts',
  'tsx',
  'js',
  'mjs',
  'cjs',
]);

/** Глубже каталог не бывает: предел против переполнения стека на выродившемся вводе. */
const MAX_DEPTH = 64;
/** Ключ без кавычек: идентификатор или число (липкая: ищется ровно с позиции). */
const KEY = /[A-Za-z_$][\w$]*|\d+/y;
/** Слово перед методом объекта: `get b() {}`, `set s(v) {}`, `async f() {}`. */
const MODIFIERS: ReadonlySet<string> = new Set(['get', 'set', 'async']);
/** Слово, которым выражение продолжается на следующей строке, а не начинается новый ключ. */
const CONTINUES: ReadonlySet<string> = new Set(['as', 'satisfies', 'in', 'instanceof']);

function flatten(value: unknown, prefix: string, out: Map<string, string | null>, depth = 0): void {
  if (value !== null && typeof value === 'object') {
    if (depth >= MAX_DEPTH)
      throw new Error(`catalog nested too deep (more than ${MAX_DEPTH} levels)`);
    for (const [k, v] of Object.entries(value as Record<string, unknown>))
      flatten(v, prefix === '' ? k : `${prefix}.${k}`, out, depth + 1);
    return;
  }
  if (prefix === '') throw new Error('the catalog is not an object');
  out.set(prefix, typeof value === 'string' ? value : value === null ? null : String(value));
}

class Reader {
  i = 0;
  partial = false;
  readonly s: string;
  constructor(s: string) {
    this.s = s;
  }

  fail(what: string): never {
    const line = this.s.slice(0, this.i).split('\n').length;
    throw new Error(`line ${line}: ${what}`);
  }

  skip(): void {
    for (;;) {
      while (this.i < this.s.length && /\s/.test(this.s[this.i] as string)) this.i += 1;
      if (this.s.startsWith('//', this.i)) {
        const end = this.s.indexOf('\n', this.i);
        this.i = end < 0 ? this.s.length : end;
      } else if (this.s.startsWith('/*', this.i)) {
        const end = this.s.indexOf('*/', this.i + 2);
        if (end < 0) this.fail('unclosed comment');
        this.i = end + 2;
      } else return;
    }
  }

  /**
   * Значение экранирования `\next` (`at` — позиция `next`); `move` сдвигает позицию на последний
   * съеденный знак (`\x41`, `é`, `\u{1F600}`, перенос строки после `\`).
   */
  escape(next: string, at: number, move: (to: number) => void): string {
    const simple: Record<string, string> = { n: '\n', t: '\t', r: '\r', b: '\b', f: '\f', v: '\v' };
    if (next in simple) return simple[next] as string;
    if (next === '0') return '\0';
    if (next === '\n') return '';
    if (next === '\r') {
      if (this.s[at + 1] === '\n') move(at + 1);
      return '';
    }
    if (next === 'x') {
      const hex = this.s.slice(at + 1, at + 3);
      if (/^[0-9a-fA-F]{2}$/.test(hex)) {
        move(at + 2);
        return String.fromCharCode(parseInt(hex, 16));
      }
    }
    if (next === 'u') {
      const braced = /^\{([0-9a-fA-F]{1,6})\}/.exec(this.s.slice(at + 1, at + 9));
      if (braced) {
        const code = parseInt(braced[1] as string, 16);
        if (code <= 0x10ffff) {
          move(at + braced[0].length);
          return String.fromCodePoint(code);
        }
      }
      const hex = this.s.slice(at + 1, at + 5);
      if (/^[0-9a-fA-F]{4}$/.test(hex)) {
        move(at + 4);
        return String.fromCharCode(parseInt(hex, 16));
      }
    }
    return next;
  }

  /** Литерал строки `'…'`, `"…"` или шаблон без подстановок; иначе `null` (позиция не сдвинута). */
  string(): string | null {
    const q = this.s[this.i];
    if (q !== "'" && q !== '"' && q !== '`') return null;
    let out = '';
    let j = this.i + 1;
    for (; j < this.s.length; j += 1) {
      const ch = this.s[j] as string;
      if (ch === '\\') {
        const next = this.s[j + 1] ?? '';
        j += 1;
        out += this.escape(next, j, (to) => {
          j = to;
        });
        continue;
      }
      if (ch === q) break;
      if (q === '`' && ch === '$' && this.s[j + 1] === '{') return null;
      if (q !== '`' && ch === '\n') this.fail('unterminated string');
      out += ch;
    }
    if (j >= this.s.length) this.fail('unterminated string');
    this.i = j + 1;
    return out;
  }

  /** Строка или шаблон в кавычках: шаблон с подстановкой пропускается до закрывающей кавычки. */
  quoted(): void {
    if (this.string() !== null) return;
    const end = this.s.indexOf('`', this.i + 1);
    if (end < 0) this.fail('unterminated template');
    this.i = end + 1;
  }

  /** `/` начинает литерал регулярного выражения, а не деление: перед ним оператор или начало. */
  regexAllowed(from: number): boolean {
    let j = this.i - 1;
    while (j >= from && /\s/.test(this.s[j] as string)) j -= 1;
    return j < from || '(,=:[!&|?{};+-*%<>~^'.includes(this.s[j] as string);
  }

  /** Литерал регулярного выражения `/…/флаги` от `/` на позиции: кавычки внутри не строки. */
  regex(): void {
    let inClass = false;
    this.i += 1;
    while (this.i < this.s.length) {
      const ch = this.s[this.i] as string;
      if (ch === '\n') this.fail('unterminated regular expression');
      if (ch === '\\') this.i += 2;
      else if (ch === '[') {
        inClass = true;
        this.i += 1;
      } else if (ch === ']') {
        inClass = false;
        this.i += 1;
      } else if (ch === '/' && !inClass) {
        this.i += 1;
        while (this.i < this.s.length && /[a-z]/.test(this.s[this.i] as string)) this.i += 1;
        return;
      } else this.i += 1;
    }
    this.fail('unterminated regular expression');
  }

  /** Скобочная группа `[…]` от `[` до парной `]`: вычисляемый ключ; строки внутри — через `quoted`. */
  bracket(): void {
    let depth = 0;
    while (this.i < this.s.length) {
      const ch = this.s[this.i] as string;
      if (ch === "'" || ch === '"' || ch === '`') {
        this.quoted();
        continue;
      }
      this.i += 1;
      if (ch === '[') depth += 1;
      else if (ch === ']') {
        depth -= 1;
        if (depth === 0) return;
      }
    }
    this.fail('unclosed "[" of a computed key');
  }

  /** Выражение до `,`/`}` своего уровня (не литерал): пропускается, значение не судится. */
  expression(): void {
    let depth = 0;
    const start = this.i;
    while (this.i < this.s.length) {
      const ch = this.s[this.i] as string;
      if (ch === "'" || ch === '"' || ch === '`') {
        this.quoted();
        continue;
      }
      if (ch === '/') {
        const next = this.s[this.i + 1];
        if (next === '/') {
          const end = this.s.indexOf('\n', this.i);
          this.i = end < 0 ? this.s.length : end;
          continue;
        }
        if (next === '*') {
          const end = this.s.indexOf('*/', this.i + 2);
          if (end < 0) this.fail('unclosed comment');
          this.i = end + 2;
          continue;
        }
        if (this.regexAllowed(start)) {
          this.regex();
          continue;
        }
      }
      if ('([{'.includes(ch)) depth += 1;
      else if (')]}'.includes(ch)) {
        if (depth === 0) break;
        depth -= 1;
      } else if (ch === ',' && depth === 0) break;
      this.i += 1;
    }
    if (this.i === start) this.fail('value expected');
  }

  /** С позиции начинается ключ члена объекта: идентификатор, число, строка, `[` или `*`. */
  startsMember(): boolean {
    const ch = this.s[this.i];
    return ch !== undefined && (this.startsKey() || ch === '[' || ch === '*');
  }

  /**
   * С позиции начинается ключ без знаков: идентификатор, число или строка. Слово продолжения
   * выражения (`as`, `satisfies`, `in`, `instanceof`) — не ключ.
   */
  startsKey(): boolean {
    const ch = this.s[this.i];
    if (ch === undefined) return false;
    if (ch === "'" || ch === '"' || ch === '`') return true;
    KEY.lastIndex = this.i;
    const m = KEY.exec(this.s);
    return m !== null && !CONTINUES.has(m[0]);
  }

  object(prefix: string, out: Map<string, string | null>, depth = 0): void {
    if (depth >= MAX_DEPTH) this.fail(`catalog nested too deep (more than ${MAX_DEPTH} levels)`);
    if (this.s[this.i] !== '{') this.fail('"{" expected');
    this.i += 1;
    for (;;) {
      this.skip();
      if (this.s[this.i] === '}') {
        this.i += 1;
        return;
      }
      if (this.s.startsWith('...', this.i)) {
        this.partial = true;
        this.i += 3;
        this.expression();
      } else {
        let key = this.string();
        let bare = false;
        let method = false;
        let computed = false;
        for (;;) {
          if (key === null && this.s[this.i] === '*') {
            // Генератор `*g() {}`: после звезды идёт настоящий ключ.
            this.i += 1;
            this.skip();
            method = true;
          }
          if (key === null && this.s[this.i] === '[') {
            this.bracket();
            this.partial = true;
            computed = true;
            break;
          }
          if (key === null) key = this.string();
          if (key === null) {
            KEY.lastIndex = this.i;
            const m = KEY.exec(this.s);
            if (!m) this.fail('key expected');
            key = m[0];
            bare = true;
            this.i += key.length;
          }
          this.skip();
          // `get b() {}`, `set s(v) {}`, `async f() {}`: слово — признак метода, ключ следом.
          if (!(bare && MODIFIERS.has(key) && this.startsMember())) break;
          key = null;
          bare = false;
          method = true;
        }
        this.skip();
        if (computed) {
          // `[K]: 'v'` и `[K]() {}`: набор ключей неполон, значение не судится.
          if (this.s[this.i] === '(') this.expression();
          else {
            if (this.s[this.i] !== ':') this.fail('":" expected after a computed key');
            this.i += 1;
            this.skip();
            this.expression();
          }
          this.skip();
          if (this.s[this.i] === ',') this.i += 1;
          continue;
        }
        const name = key as string;
        const path = prefix === '' ? name : `${prefix}.${name}`;
        const next = this.s[this.i];
        if (bare && !method && (next === ',' || next === '}')) {
          // Сокращённая запись `{ greet }`: ключ есть, значение — выражение.
          out.set(path, null);
        } else if ((bare || method) && next === '(') {
          // Метод `greet() { … }`: ключ есть, значение — выражение.
          this.expression();
          out.set(path, null);
        } else {
          if (next !== ':') this.fail(`":" expected after key ${key}`);
          this.i += 1;
          this.skip();
          if (this.s[this.i] === '{') this.object(path, out, depth + 1);
          else {
            const start = this.i;
            let value = this.string();
            if (value === null) this.expression();
            else {
              const at = this.i;
              this.skip();
              const crossed = this.s.slice(at, this.i).includes('\n');
              const after = this.s[this.i];
              if (after !== ',' && after !== '}') {
                // Новый ключ на следующей строке без запятой: не продолжение значения, а пропуск запятой.
                if (crossed && this.startsKey()) this.fail('"," expected between catalog entries');
                // Строка — лишь начало выражения (склейка, приведение, вызов): значение не литерал.
                this.i = start;
                this.expression();
                value = null;
              }
            }
            out.set(path, value);
          }
        }
      }
      this.skip();
      if (this.s[this.i] === ',') this.i += 1;
      else if (this.s[this.i] !== '}') this.fail('"," or "}" expected');
    }
  }
}

/**
 * Начало литерала каталога в модуле: после `export const X … =`, `export default`, `module.exports =`.
 * Кандидатов может быть несколько (`export const defaults = {…}` перед `export const en = {…}`):
 * берётся тот, чьё имя — имя файла (`en`), затем `default`/`module.exports`, затем первый.
 * Нет ни одного экспорта — первый `= {` в файле.
 */
function literalStart(text: string, stem: string): number {
  const found: { at: number; name: string }[] = [];
  const collect = (re: RegExp, nameOf: (m: RegExpMatchArray) => string): void => {
    for (const m of text.matchAll(re)) {
      const at = (m.index as number) + m[0].length;
      if (text[at] === '{') found.push({ at, name: nameOf(m) });
    }
  };
  collect(/export\s+const\s+([\w$]+)[^=]*=\s*/g, (m) => m[1] as string);
  collect(/export\s+default\s+/g, () => 'default');
  collect(/module\.exports\s*=\s*/g, () => 'default');
  // Объект объявлен отдельно, а отдан именем: `export default en;`, `export { en };`, `module.exports = en;`.
  const declared = (ident: string, exported: string): void => {
    for (const m of text.matchAll(declaration(ident))) {
      const at = (m.index as number) + m[0].length;
      if (text[at] === '{') found.push({ at, name: exported });
    }
  };
  for (const m of text.matchAll(
    /(?:export\s+default\s+|module\.exports\s*=\s*)([A-Za-z_$][\w$]*)(?![\w$.(])/g,
  ))
    declared(m[1] as string, 'default');
  for (const m of text.matchAll(/export\s*\{([^}]*)\}/g))
    for (const part of (m[1] as string).split(',')) {
      const [ident, alias] = part.trim().split(/\s+as\s+/);
      if (ident) declared(ident, alias ?? ident);
    }
  const chosen =
    found.find((f) => f.name === stem) ?? found.find((f) => f.name === 'default') ?? found[0];
  return chosen ? chosen.at : -1;
}

/** `const ident … =` перед значением: тип между именем и `=` допустим. */
function declaration(ident: string): RegExp {
  return new RegExp(`(?:const|let|var)\\s+${ident.replace(/\$/g, '\\$')}(?![\\w$])[^=]*=\\s*`, 'g');
}

function moduleCatalog(path: string, text: string): Catalog {
  const name = path.slice(path.lastIndexOf('/') + 1);
  const dot = name.lastIndexOf('.');
  const at = literalStart(text, dot > 0 ? name.slice(0, dot) : name);
  if (at < 0) throw new Error(NO_LITERAL);
  const r = new Reader(text);
  r.i = at;
  const entries = new Map<string, string | null>();
  r.object('', entries);
  return { entries, partial: r.partial };
}

/** Текст отказа модуля без литерала каталога: файл не каталог (помощник, индекс), а не порча. */
export const NO_LITERAL = 'no object literal of the catalog';

export function parseCatalog(path: string, raw: string): Catalog {
  const text = stripBom(raw);
  const ext = extOf(path);
  if (ext === 'json') {
    const entries = new Map<string, string | null>();
    flatten(JSON.parse(text) as unknown, '', entries);
    return { entries, partial: false };
  }
  if (ext === 'yaml' || ext === 'yml') {
    const entries = new Map<string, string | null>();
    flatten(parseYaml(text), '', entries);
    return { entries, partial: false };
  }
  return moduleCatalog(path, text);
}

/** Языки ISO 639-1: имя файла из двух букв, которого здесь нет (`ui`, `xx`), не локаль. */
const LANGUAGES: ReadonlySet<string> = new Set(
  (
    'aa ab ae af ak am an ar as av ay az ba be bg bh bi bm bn bo br bs ca ce ch co cr cs cu cv cy da de dv dz ' +
    'ee el en eo es et eu fa ff fi fj fo fr fy ga gd gl gn gu gv ha he hi ho hr ht hu hy hz ia id ie ig ii ik ' +
    'io is it iu ja jv ka kg ki kj kk kl km kn ko kr ks ku kv kw ky la lb lg li ln lo lt lu lv mg mh mi mk ml ' +
    'mn mr ms mt my na nb nd ne ng nl nn no nr nv ny oc oj om or os pa pi pl ps pt qu rm rn ro ru rw sa sc sd ' +
    'se sg si sk sl sm sn so sq sr ss st su sv sw ta te tg th ti tk tl tn to tr ts tt tw ty ug uk ur uz ve vi ' +
    'vo wa wo xh yi yo za zh zu'
  ).split(' '),
);
const LOCALE_SHAPE = /^([a-z]{2})(?:[-_][A-Za-z]{4})?(?:[-_](?:[A-Z]{2}|\d{3}))?$/;

/**
 * Имя локали: `en`, `ru`, `pt-BR`, `zh_Hant`, `zh-Hant-TW`: язык ISO 639-1, затем письмо (4 буквы) и
 * регион (2 буквы или 3 цифры). Трёхбуквенный язык (`fil`) неотличим от имени файла (`app.json`,
 * `nav.ts`), слово после дефиса (`is-rtl`, `my-locale`) — не регион: набор собрал бы чужой файл.
 */
export const LOCALE: { test(name: string): boolean } = {
  test(name) {
    const m = LOCALE_SHAPE.exec(name);
    return m !== null && LANGUAGES.has(m[1] as string);
  },
};
