import type { MutantPlanRow } from '@agentdeck/contracts/core/records';
import { unquoteGitPath } from '../../lib/git-path/git-path.ts';

/**
 * План мутантов из диффа — один генератор на ядро: ступень L4 делегата (этап 18, §3.5) и счёт силы
 * тестов библиотеки (этап 13, P3) берут операторы и разбор диффа отсюда. Прогон плана — `runPlan`
 * этой же папки; второго мутатора нет.
 */

/** Строка, добавленная диффом: файл, номер в новой версии, текст без `+`. */
export interface AddedLine {
  file: string;
  line: number;
  text: string;
}

type Operator = readonly [RegExp, string];

/** Один токен — одна смысловая инверсия; первая подходящая в строке. */
const CODE_OPERATORS: readonly Operator[] = [
  [/===/, '!=='],
  [/!==/, '==='],
  [/ == /, ' != '],
  [/ != /, ' == '],
  [/ <= /, ' < '],
  [/ >= /, ' > '],
  [/ < /, ' <= '],
  [/ > /, ' >= '],
  [/&&/, '||'],
  [/\|\|/, '&&'],
  [/\b(true|True)\b/, 'false'],
  [/\b(false|False)\b/, 'true'],
  [/ \+ /, ' - '],
  [/ - /, ' + '],
];

/** Слова-операторы Python: в JS/TS `and`/`or`/`not` — имена, не логика. */
const WORD_OPERATORS: readonly Operator[] = [
  [/\band\b/, 'or'],
  [/\bor\b/, 'and'],
  [/\bnot /, ''],
];

export const MUTATION_OPERATORS: readonly Operator[] = [...CODE_OPERATORS, ...WORD_OPERATORS];

const MASK = '_';

/** Слова, после которых `/` открывает литерал регулярки, а не делит. */
const BEFORE_REGEX = /(?:^|[^\w$.])(?:return|typeof|case|in|of|delete|void|throw|new|else|do)$/;

/**
 * Конец литерала регулярки, что открывает `/` на `at` (после флагов), или `undefined`, если это
 * деление. Литерал стоит там, где ждут значение: в начале строки, после `( , = : [ ! & | ? { } ; + - * % < > ~ ^`
 * или слова-оператора; после имени, числа и `)` — деление. Закрывающая `/` ищется мимо `\\x` и
 * классов `[...]`; не нашлась на строке — это деление. Эвристика строки, не разбор JS (F-357).
 */
function regexLiteralEnd(text: string, at: number): number | undefined {
  const before = text.slice(0, at).trimEnd();
  const prev = before.slice(-1);
  const value =
    prev === '' ||
    /[(,=:[!&|?{};*%<>~^]/.test(prev) ||
    BEFORE_REGEX.test(before) ||
    ((prev === '+' || prev === '-') && before.slice(-2, -1) !== prev);
  if (!value) return undefined;
  let inClass = false;
  for (let j = at + 1; j < text.length; j += 1) {
    const c = text[j]!;
    if (c === '\\') j += 1;
    else if (c === '[') inClass = true;
    else if (c === ']') inClass = false;
    else if (c === '/' && !inClass) {
      let stop = j + 1;
      while (stop < text.length && /[a-z]/i.test(text[stop]!)) stop += 1;
      return stop;
    }
  }
  return undefined;
}

/**
 * Строка, где литералы и хвостовые комментарии закрыты `_` той же длины: оператор ищется в коде, а
 * не в тексте сообщения или комментарии (F-78). Незакрытая кавычка — закрыто до конца строки.
 */
export function maskLine(text: string, options: MutateLineOptions = {}): string {
  let out = '';
  for (let i = 0; i < text.length;) {
    const ch = text[i]!;
    if ((ch === '/' && text[i + 1] === '/') || (ch === '#' && options.hashComments)) {
      out += MASK.repeat(text.length - i);
      break;
    }
    if (ch === '/' && text[i + 1] !== '*') {
      const stop = regexLiteralEnd(text, i);
      if (stop !== undefined) {
        out += MASK.repeat(stop - i);
        i = stop;
        continue;
      }
    }
    if (ch === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      const stop = end === -1 ? text.length : end + 2;
      out += MASK.repeat(stop - i);
      i = stop;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      let j = i + 1;
      while (j < text.length && text[j] !== ch) j += text[j] === '\\' ? 2 : 1;
      const stop = Math.min(j + 1, text.length);
      out += MASK.repeat(stop - i);
      i = stop;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

export interface MutateLineOptions {
  /** Строка из JS/TS: слова `and`/`or`/`not` не операторы. */
  jsOnly?: boolean;
  /** Строка из Python: `#` открывает комментарий до конца строки (в JS/TS `#x` — приватное поле). */
  hashComments?: boolean;
}

/** Строка с первым подходящим оператором; `null` — мутировать в строке нечего. */
export function mutateLine(text: string, options: MutateLineOptions = {}): string | null {
  const masked = maskLine(text, options);
  const operators = options.jsOnly ? CODE_OPERATORS : MUTATION_OPERATORS;
  for (const [re, to] of operators) {
    const hit = re.exec(masked);
    if (hit) return `${text.slice(0, hit.index)}${to}${text.slice(hit.index + hit[0].length)}`;
  }
  return null;
}

/** Имя файла из заголовка `+++`: C-кавычки git (`"b/\320\277.ts"`) раскрыты, `b/` и хвостовой таб сняты. */
function fileOfHeader(raw: string): string | null {
  // Хвостовой таб git ставит и за закрывающей кавычкой, если в имени есть пробел (F-93): снять до разбора кавычек.
  let name = raw.slice(4).replace(/\t$/, '');
  if (name === '/dev/null') return null;
  if (name.startsWith('"') && name.endsWith('"') && name.length >= 2) name = unquoteGitPath(name);
  return name.replace(/^b\//, '');
}

/** Строки, добавленные диффом `-U0`, по файлам (номер — в новой версии). */
export function addedLines(diff: string): AddedLine[] {
  const out: AddedLine[] = [];
  let file: string | null = null;
  let line = 0;
  // Сколько строк текущего ханка ещё не прочитано: внутри ханка `+++ i;` — добавленная `++ i;`, а не заголовок (F-143).
  let oldLeft = 0;
  let newLeft = 0;
  for (const raw of diff.split('\n')) {
    // Пустая строка внутри ханка — контекст с обрезанным пробелом (F-359), не конец ханка.
    if ((oldLeft > 0 || newLeft > 0) && (raw === '' || /^[-+ \\]/.test(raw))) {
      if (raw.startsWith('+')) newLeft -= 1;
      else if (raw.startsWith('-')) oldLeft -= 1;
      else if (raw.startsWith(' ') || raw === '') {
        oldLeft -= 1;
        newLeft -= 1;
      }
      if (file && raw.startsWith('+')) {
        // Файл с CRLF: `git diff` печатает `\r` в конце строки — текст мутанта без него (как у `uniqueEdit`).
        out.push({ file, line, text: raw.slice(1).replace(/\r$/, '') });
        line += 1;
      } else if (raw.startsWith(' ') || raw === '') line += 1;
      continue;
    }
    oldLeft = 0;
    newLeft = 0;
    if (raw.startsWith('+++ ')) {
      file = fileOfHeader(raw);
      continue;
    }
    const hunk = /^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(raw);
    if (hunk) {
      line = Number(hunk[2]);
      oldLeft = Number(hunk[1] ?? 1);
      newLeft = Number(hunk[3] ?? 1);
      continue;
    }
    if (file && raw.startsWith('+')) {
      // Файл с CRLF: `git diff` печатает `\r` в конце строки — текст мутанта без него (как у `uniqueEdit`).
      out.push({ file, line, text: raw.slice(1).replace(/\r$/, '') });
      line += 1;
    }
  }
  return out;
}

/** Новый файл вне индекса (`git diff` его не видит): каждая строка — добавленная. */
export function addedLinesOfNewFile(file: string, body: string): AddedLine[] {
  const lines = body.split(/\r?\n/);
  if (lines.at(-1) === '') lines.pop();
  return lines.map((text, i) => ({ file, line: i + 1, text }));
}

/** Тест vitest (`*.test.ts`, `*.spec.mjs`…) — раннер мутанта ядра знает только его. */
export const VITEST_SPEC = /\.(test|spec)\.[cm]?[jt]sx?$/;
const VITEST_CODE = /\.[cm]?[jt]sx?$/;
const COMMENT = /^\s*(\/\/|#|\*|\/\*)/;
export const MAX_DIFF_MUTANTS = 10;

/** Имя теста строки плана, которое значит «весь файл теста» (`vitestRunner` не ставит `-t`). */
export const WHOLE_SPEC = '*';

export interface DiffPlan {
  /** Изменённые тесты vitest — ими бьётся каждый мутант. */
  specs: string[];
  /** Строки плана: мутант × тест, `test` = `WHOLE_SPEC`. */
  rows: MutantPlanRow[];
  /** Мутанты по порядку: ключ строки плана `file:line`. */
  mutants: { key: string; file: string; line: number; from: string; to: string }[];
}

/**
 * `find`/`replace` мутанта, которые встречаются в файле ровно раз: строка целиком, иначе со строкой
 * выше, иначе со строкой ниже (`runPlan` применяет только единственное вхождение). Текста файла нет
 * (план без чтения) — строка как есть; не уникальна и с соседями — `null`, лимит на неё не тратится.
 */
function uniqueEdit(
  body: string | undefined,
  line: number,
  from: string,
  to: string,
): { find: string; replace: string } | null {
  if (body === undefined) return { find: from, replace: to };
  // Переводы строк — как у `rowForEol` в `runPlan`: многострочный `find` пишется через `\n`.
  const text = body.replace(/\r\n/g, '\n');
  const lines = text.split('\n');
  // Вхождения внахлёст тоже считаются: три одинаковые строки дают окно «строка\nстрока» дважды.
  const once = (s: string): boolean => {
    const first = text.indexOf(s);
    return first !== -1 && text.indexOf(s, first + 1) === -1;
  };
  if (once(from)) return { find: from, replace: to };
  const above = lines[line - 2];
  if (above !== undefined && once(`${above}\n${from}`))
    return { find: `${above}\n${from}`, replace: `${above}\n${to}` };
  const below = lines[line];
  if (below !== undefined && once(`${from}\n${below}`))
    return { find: `${from}\n${below}`, replace: `${to}\n${below}` };
  return null;
}

/**
 * План из добавленных строк: мутанты в строках кода (не тесты, не комментарии) по кругу между
 * файлами, чтобы один большой файл не съел лимит; каждый мутант — строкой на каждый изменённый
 * тест. `find` встречается в файле ровно раз (`uniqueEdit`, текст — из `source`): повторяющаяся
 * строка берётся с соседней, а без единственного вхождения пропускается, не съедая лимит.
 */
export function planFromAdded(
  added: readonly AddedLine[],
  max = MAX_DIFF_MUTANTS,
  source: (file: string) => string | undefined = () => undefined,
): DiffPlan {
  const specs = [...new Set(added.map((a) => a.file))].filter((f) => VITEST_SPEC.test(f));
  const byFile = new Map<string, AddedLine[]>();
  for (const a of added) {
    if (!VITEST_CODE.test(a.file) || VITEST_SPEC.test(a.file) || COMMENT.test(a.text)) continue;
    if (a.text.trim() === '') continue;
    byFile.set(a.file, [...(byFile.get(a.file) ?? []), a]);
  }
  const queues = [...byFile.values()];
  const bodies = new Map<string, string | undefined>();
  const bodyOf = (file: string): string | undefined => {
    if (!bodies.has(file)) bodies.set(file, source(file));
    return bodies.get(file);
  };
  const mutants: DiffPlan['mutants'] = [];
  const edits: { find: string; replace: string }[] = [];
  while (mutants.length < max && queues.some((q) => q.length > 0)) {
    for (const q of queues) {
      if (mutants.length >= max) break;
      for (let a = q.shift(); a; a = q.shift()) {
        const to = mutateLine(a.text, { jsOnly: true });
        if (to === null) continue;
        const edit = uniqueEdit(bodyOf(a.file), a.line, a.text, to);
        if (edit === null) continue;
        mutants.push({ key: `${a.file}:${a.line}`, file: a.file, line: a.line, from: a.text, to });
        edits.push(edit);
        break;
      }
    }
  }
  const rows = mutants.flatMap((m, i) =>
    specs.map((spec) => ({ file: m.file, ...edits[i]!, test: WHOLE_SPEC, spec })),
  );
  return { specs, rows, mutants };
}
