import { CATALOG_EXTS, LOCALE, NO_LITERAL, parseCatalog, type Catalog } from './catalog.ts';
import { dirOf, extOf, fileCoveredBy, join, minusBase, outcomeOf, withoutBom } from './common.ts';
import type { KindCheckClass, KindCheckInput, KindFinding } from './kinds.types.ts';

/**
 * Класс `translation` (этап 18, WP6, P227): каталоги переводов, тронутые куском, и их соседи по
 * набору. Набор — каталоги одного каталога с именем-локалью (`i18n/en.ts` + `i18n/ru.ts`) или
 * одноимённые файлы в каталогах-локалях (`locales/en/app.json` + `locales/ru/app.json`).
 * Правила: каталог собирается (`parse`), ключи совпадают во всех локалях (`key-missing`),
 * подстановки ключа совпадают (`placeholder-mismatch`: `{name}`, `{{name}}`, аргументы ICU
 * `{n, plural, …}`, `%s`/`%1$d`/`%(name)s`), скобки ICU парны (`icu-syntax`), перевод не пуст, где
 * другая локаль не пуста (`empty-value`). Каталог с разворотом (`...base`) ключи не теряет — он
 * неполон, отсутствие ключа в нём не находка. Есть основа правки (`input.base`) — набор судится и
 * на основе, находка, что была там, шаг не красит; модуль без литерала, что был каталогом в основе, —
 * находка `parse`, а не помощник рядом.
 */

export const TRANSLATION_GLOBS = [
  '**/i18n/**',
  '**/locales/**',
  '**/locale/**',
  '**/lang/**',
  '**/*.po',
  '**/*.pot',
];

interface Member {
  locale: string;
  path: string;
}

/** Набор каталогов файла; не каталог (индекс, типы) — `null`. */
function setOf(input: KindCheckInput, path: string): Member[] | null {
  const ext = extOf(path);
  if (!CATALOG_EXTS.has(ext)) return null;
  const dir = dirOf(path);
  const name = path.slice(dir.length === 0 ? 0 : dir.length + 1);
  const stem = name.slice(0, -(ext.length + 1));
  const byLocale = (a: Member, b: Member) => a.locale.localeCompare(b.locale);
  // Каталог-локаль (`locales/ru/app.json`) — набор одноимённых файлов соседних локалей.
  const locale = dir.slice(dir.lastIndexOf('/') + 1);
  if (LOCALE.test(locale)) {
    const root = dirOf(dir);
    const set = (input.list(root) ?? [])
      .filter((d) => LOCALE.test(d) && input.exists(join(join(root, d), name)))
      .map((d) => ({ locale: d, path: join(join(root, d), name) }))
      .sort(byLocale);
    if (set.length > 1 || !LOCALE.test(stem)) return set;
  }
  if (!LOCALE.test(stem)) return null;
  return (input.list(dir) ?? [])
    .filter((n) => extOf(n) === ext && LOCALE.test(n.slice(0, -(ext.length + 1))))
    .map((n) => ({ locale: n.slice(0, -(ext.length + 1)), path: join(dir, n) }))
    .sort(byLocale);
}

/** Формат printf: `%s`, `%1$d`, `%(name)s`; пробел — не флаг (`50% off` — проза, не формат). */
const PRINTF = /%(?:\(([\w.]+)\))?(?:(\d+)\$)?[-+0#]*(?:[1-9]\d*)?(?:\.\d+)?([sdifjoxXeEgGc%])/g;
/** `{{name}}` (i18next, vue-i18n, mustache) с необязательным форматом после запятой. */
const MUSTACHE = /\{\{-?\s*([\w.$-]+)\s*-?(?:,[^{}]*)?\}\}/y;
const ICU_NAME = /\s*([\w.$-]+)\s*/y;
const ICU_SELECTOR = /[^\s{}]+/y;
const BRANCH_TYPES: ReadonlySet<string> = new Set(['plural', 'select', 'selectordinal']);
const MAX_ICU_DEPTH = 64;

interface Icu {
  s: string;
  i: number;
  /** Открытых `{` сейчас — для сообщения «не закрыта скобка». */
  open: number;
  args: Set<string>;
}

const unclosed = (st: Icu): Error => new Error(`${st.open} unclosed "{"`);

function skipSpaces(st: Icu): void {
  while (st.i < st.s.length && /\s/.test(st.s[st.i] as string)) st.i += 1;
}

/**
 * Текст сообщения: аргументы `{name}`, `{{name}}`, `{n, plural, …}`. `inBranch` — это тело ветки
 * или аргумента: оно кончается на своей `}` (не съедается), а конец строки раньше — ошибка.
 * Кавычки ICU: `'{'` — буквальная скобка, `''` — апостроф; апостроф перед `{{` — элизия, не кавычка.
 */
function parseMessage(st: Icu, inBranch: boolean): void {
  const { s } = st;
  let quoted = false;
  while (st.i < s.length) {
    const ch = s[st.i] as string;
    if (ch === "'") {
      const next = s[st.i + 1];
      if (next === "'") st.i += 2;
      else if (quoted || next === '}' || (next === '{' && s[st.i + 2] !== '{')) {
        quoted = !quoted;
        st.i += 1;
      } else st.i += 1;
      continue;
    }
    if (quoted) st.i += 1;
    else if (ch === '{') parseArgument(st);
    else if (ch === '}') {
      if (inBranch) return;
      throw new Error('"}" without "{"');
    } else st.i += 1;
  }
  if (inBranch) throw unclosed(st);
}

/** Закрывающая `}` тела; без неё — ошибка. */
function closeBrace(st: Icu): void {
  if (st.s[st.i] !== '}') throw unclosed(st);
  st.i += 1;
  st.open -= 1;
}

/** Тело формата без разбора (`{n, number, ::currency}`): до своей `}` с учётом вложенных. */
function skipStyle(st: Icu): void {
  let depth = 0;
  while (st.i < st.s.length) {
    const ch = st.s[st.i] as string;
    st.i += 1;
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      if (depth === 0) {
        st.i -= 1;
        return closeBrace(st);
      }
      depth -= 1;
    }
  }
  throw unclosed(st);
}

/** Ветки `plural`/`select`: `one {…} other {…}`; тело ветки — вложенное сообщение, не аргумент. */
function parseBranches(st: Icu): void {
  for (;;) {
    skipSpaces(st);
    if (st.i >= st.s.length) throw unclosed(st);
    if (st.s[st.i] === '}') return closeBrace(st);
    ICU_SELECTOR.lastIndex = st.i;
    const sel = ICU_SELECTOR.exec(st.s);
    if (!sel) throw new Error('a plural or select branch needs a key before "{"');
    st.i += sel[0].length;
    skipSpaces(st);
    if (st.s[st.i] !== '{') continue; // `offset:1`
    st.i += 1;
    st.open += 1;
    parseMessage(st, true);
    closeBrace(st);
  }
}

function parseArgument(st: Icu): void {
  const { s } = st;
  if (s[st.i + 1] === '{') {
    MUSTACHE.lastIndex = st.i;
    const m = MUSTACHE.exec(s);
    if (m) {
      st.args.add(m[1] as string);
      st.i += m[0].length;
      return;
    }
  }
  st.open += 1;
  if (st.open > MAX_ICU_DEPTH) throw new Error('braces nested too deep');
  st.i += 1;
  ICU_NAME.lastIndex = st.i;
  const name = ICU_NAME.exec(s);
  const after = name ? s[st.i + name[0].length] : undefined;
  if (!name || (after !== '}' && after !== ',')) {
    // Не аргумент (`{ x y }`, `{}`): скобки парны, внутри обычный текст.
    parseMessage(st, true);
    return closeBrace(st);
  }
  st.args.add(name[1] as string);
  st.i += name[0].length + 1;
  if (after === '}') {
    st.open -= 1;
    return;
  }
  const type = /\s*([A-Za-z]*)\s*/y;
  type.lastIndex = st.i;
  const t = type.exec(s) as RegExpExecArray;
  st.i += t[0].length;
  if (s[st.i] === '}') return closeBrace(st);
  if (s[st.i] !== ',') throw unclosed(st);
  st.i += 1;
  if (BRANCH_TYPES.has((t[1] as string).toLowerCase())) parseBranches(st);
  else skipStyle(st);
}

/** Аргументы фигурных скобок (ICU и `{{x}}`) и форматы printf одного значения; кривые скобки — ошибка. */
export function placeholdersOf(value: string): { args: string[]; printf: string[] } {
  const printf: string[] = [];
  for (const m of value.matchAll(PRINTF)) {
    if (m[3] === '%') continue;
    printf.push(m[1] ? `%(${m[1]})${m[3]}` : m[2] ? `%${m[2]}$${m[3]}` : `%${m[3]}`);
  }
  const st: Icu = { s: value, i: 0, open: 0, args: new Set() };
  parseMessage(st, false);
  return { args: [...st.args].sort(), printf: printf.sort() };
}

const same = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((x, i) => x === b[i]);

/** Был ли файл в основе каталогом (объект-литерал, пусть и нечитаемый), а не помощником рядом. */
function wasCatalog(base: KindCheckInput['base'], path: string): boolean {
  const text = base ? base.read(path) : null;
  if (text === null) return false;
  try {
    parseCatalog(path, text);
    return true;
  } catch (error) {
    return (error as Error).message !== NO_LITERAL;
  }
}

/**
 * Судит набор и называет судимые файлы: каталоги, что собрались, и те, чей разбор уже находка.
 * Меньше двух каталогов и ни одной находки — пусто: файлы набора не судимы. `base` — основа правки:
 * по ней видно, что модуль без литерала был каталогом (поломка, а не помощник рядом, F-138).
 */
function judgeSet(
  members: readonly Member[],
  input: KindCheckInput,
  out: KindFinding[],
  reasons: string[],
  base?: KindCheckInput['base'],
): string[] {
  const catalogs: { m: Member; c: Catalog }[] = [];
  const failed: string[] = [];
  for (const m of members) {
    const text = input.read(m.path);
    if (text === null) {
      reasons.push(`${m.path}: not readable, left out of the set`);
      continue;
    }
    try {
      catalogs.push({ m, c: parseCatalog(m.path, text) });
    } catch (error) {
      const why = (error as Error).message;
      if (why === NO_LITERAL && !wasCatalog(base, m.path)) {
        // Модуль без объекта-каталога (помощник `to-do.ts`, индекс) — не каталог: не порча, не в набор.
        reasons.push(`${m.path}: no catalog object in it, left out of the set`);
        continue;
      }
      failed.push(m.path);
      out.push({
        rule: 'parse',
        file: m.path,
        detail:
          why === NO_LITERAL
            ? `the ${m.locale} catalog is no longer an object literal (it was one before the step)`
            : `the ${m.locale} catalog does not build: ${why}`,
      });
    }
  }
  if (catalogs.length < 2) {
    reasons.push(
      `${members.map((m) => m.path).join(', ')}: fewer than two catalogs, parity not judged`,
    );
    // Каталог, который не собрался, — уже находка: судили.
    return failed;
  }
  const keys = new Set(catalogs.flatMap(({ c }) => [...c.entries.keys()]));
  for (const key of [...keys].sort()) {
    const having = catalogs.filter(({ c }) => c.entries.has(key));
    for (const { m, c } of catalogs)
      if (!c.entries.has(key) && !c.partial)
        out.push({
          rule: 'key-missing',
          file: m.path,
          detail: `${key} is in ${having.map((h) => h.m.locale).join(', ')} but not in ${m.locale}`,
        });
    let ref: { locale: string; ph: ReturnType<typeof placeholdersOf>; empty: boolean } | null =
      null;
    for (const { m, c } of having) {
      const value = c.entries.get(key);
      if (value === null || value === undefined) continue;
      let ph: ReturnType<typeof placeholdersOf>;
      try {
        ph = placeholdersOf(value);
      } catch (error) {
        out.push({
          rule: 'icu-syntax',
          file: m.path,
          detail: `${key}: ${(error as Error).message}`,
        });
        continue;
      }
      const empty = value.trim() === '';
      if (ref === null) {
        ref = { locale: m.locale, ph, empty };
        continue;
      }
      if (!same(ref.ph.args, ph.args) || !same(ref.ph.printf, ph.printf))
        out.push({
          rule: 'placeholder-mismatch',
          file: m.path,
          detail: `${key}: ${m.locale} has [${[...ph.args, ...ph.printf].join(', ')}], ${ref.locale} has [${[...ref.ph.args, ...ref.ph.printf].join(', ')}]`,
        });
      if (empty !== ref.empty)
        out.push({
          rule: 'empty-value',
          file: m.path,
          detail: `${key}: ${empty ? m.locale : ref.locale} is empty, ${empty ? ref.locale : m.locale} is not`,
        });
    }
  }
  return [...catalogs.map(({ m }) => m.path), ...failed];
}

/** Находки того же набора на основе: теми же файлами набора, читаемыми из основы. */
function oldFindings(
  set: readonly Member[],
  input: KindCheckInput,
  base: NonNullable<KindCheckInput['base']>,
): KindFinding[] {
  const out: KindFinding[] = [];
  const ignored: string[] = [];
  const view: KindCheckInput = {
    ...input,
    read: (p) => base.read(p),
    exists: (p) => base.exists(p),
  };
  judgeSet(set, view, out, ignored);
  return out;
}

export const translationCheck: KindCheckClass = {
  id: 'translation',
  kind: 'translation',
  globs: TRANSLATION_GLOBS,
  run(raw) {
    const input = withoutBom(raw);
    const findings: KindFinding[] = [];
    const reasons: string[] = [];
    const judged: string[] = [];
    const seen = new Set<string>();
    for (const path of input.changed) {
      if (!fileCoveredBy(path, TRANSLATION_GLOBS)) continue;
      const set = setOf(input, path);
      if (set === null) {
        reasons.push(`${path}: not a locale catalog (name or format), not judged`);
        continue;
      }
      const key = set.map((m) => m.path).join('|');
      if (seen.has(key)) continue;
      seen.add(key);
      const got: KindFinding[] = [];
      const own = judgeSet(set, input, got, reasons, input.base);
      judged.push(...own);
      // Правка судится по тому, что она внесла: дыра, что была и в основе, шаг не красит (F-120).
      findings.push(...(input.base ? minusBase(got, oldFindings(set, input, input.base)) : got));
    }
    return outcomeOf(
      'translation',
      [...new Set(judged)],
      capFindings(findings),
      reasons,
      null,
      seen.size > 0,
    );
  },
};

/** Находок одного правила в одном файле показывается не больше этого; остальные — одной строкой. */
export const MAX_FINDINGS_PER_RULE = 50;

function capFindings(findings: readonly KindFinding[]): KindFinding[] {
  const seen = new Map<string, number>();
  const kept: KindFinding[] = [];
  for (const f of findings) {
    const key = `${f.rule}@${f.file}`;
    const n = (seen.get(key) ?? 0) + 1;
    seen.set(key, n);
    if (n <= MAX_FINDINGS_PER_RULE) kept.push(f);
  }
  for (const [key, n] of seen) {
    if (n <= MAX_FINDINGS_PER_RULE) continue;
    const at = key.indexOf('@');
    kept.push({
      rule: key.slice(0, at),
      file: key.slice(at + 1),
      detail: `${n - MAX_FINDINGS_PER_RULE} more ${key.slice(0, at)} findings not listed`,
    });
  }
  return kept;
}
