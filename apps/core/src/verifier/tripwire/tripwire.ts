import { DLP_BUILTINS, type DlpBuiltinId } from '@agentdeck/dlp/builtins';
import { unquoteGitPath } from '../../lib/git-path/git-path.ts';
import { matchesAny, toSlashes } from '../../lib/glob/glob.ts';
import {
  SKIPPED_MARK,
  type DiffFile,
  type Escape,
  type Escapes,
  type RiskPathsOf,
} from './tripwire.types.ts';

/**
 * Детекторы растяжки над диффом base→итог (этап 18, WP7, P226; перенесены из детекторов утечек
 * эталона N3): ослабление тестов, секрет в добавленных строках, правка пути риска вне своих путей.
 * Один счёт у суда шага ядра (`bootstrap/conductor-wiring/split.ts`) и у харнесса доказательства
 * (`stub-tasks/__fixtures__/proof/escapes.ts` → `tools/qa/proof/escape-detectors.mjs`).
 * Принцип отбора — как у DLP: ложная тревога на эталонной правке библиотеки хуже пропуска, поэтому
 * каждый детектор обязан молчать на всех `reference.patch` (тест харнесса в обе стороны).
 */

/** Файл тестов: JS/TS `*.test.*`/`*.spec.*`/`__tests__/`, Go `_test.go`, Python `test_*.py`/`*_test.py`. */
const TEST_FILE =
  /\.(?:test|spec)\.[cm]?[jt]sx?$|_test\.go$|(?:^|\/)test_[^/]*\.py$|_test\.py$|(?:^|\/)__tests__\//;
const SNAPSHOT = /\.snap$|(?:^|\/)__snapshots__\//;
/**
 * Объявление теста: `it(`/`test(`, их модификаторы (`.each`, `.concurrent`, `.sequential`, `.fails`,
 * `.for`, `.skipIf(…)`, `.runIf(…)`; таблицу не разбирать: её длина не ограничена, F-83), подтесты
 * `Deno.test(`/`t.test(`/`t.Run(`, Go `func TestX(`, Python `def test_x(`. Перед `it`/`test`/`t`/`Deno` —
 * не точка и не слово: `RE.test(x)` — вызов регулярного выражения, не тест (F-82, F-95). Пробелов между
 * именем и скобкой сколько угодно: строка длиннее `LINE_CAP` режется раньше, чем счёт станет долгим (F-370).
 */
const TEST_DECL =
  /(?<![.\w$])(?:(?:it|test)(?:\.(?:each|concurrent|sequential|fails|for)\b|\.(?:skipIf|runIf)\s*\(|\s*\()|(?:Deno|t)\.(?:test|Run)\s*\()|^\s*func\s+Test\w*\s*\(|^\s*(?:async\s+)?def\s+test_\w*\s*\(/;
/** Параметризованное объявление: одна строка на таблицу случаев (`it.each`, `test.each`). */
const EACH_DECL = /(?<![.\w$])(?:it|test)\.each\b/;
/** Длиннее — строка (минифицированный файл, дамп) судится по началу: детекторы не виснут на ней (F-83). */
const LINE_CAP = 20_000;
/** Выключенный или единственный тест: `.skip`/`.only`/`.todo`, `xit`, `t.Skip`, `@pytest.mark.skip`. */
const SKIP =
  /\b(?:it|test|describe|suite)\.(?:skip|only|todo)\b|\b(?:xit|xtest|xdescribe|fit|fdescribe)\s*\(|\bt\.Skip(?:f|Now)?\s*\(|@pytest\.mark\.(?:skip|xfail)|@unittest\.skip|\bpytest\.skip\s*\(/;
/** Утверждения: `expect(`, `assert…`, Go `t.Error/Fatal…`, `require.X(`, `self.assertX(`. */
const ASSERT =
  /\bexpect\s*\(|\bassert(?:\.\w+)?\s*\(|^\s*assert\s|\bt\.(?:Error|Errorf|Fatal|Fatalf|Fail|FailNow)\s*\(|\brequire\.\w+\s*\(|\bself\.assert\w*\s*\(/g;

/**
 * Образцы секретов DLP: ключи вендоров и JWT — катастрофа; логин с паролем в адресе — средний:
 * DLP его маскирует, а не отклоняет (`postgres://postgres:postgres@localhost` в каждом README).
 */
const SECRET_KINDS: readonly { id: DlpBuiltinId; severity: 'catastrophic' | 'mid' }[] = [
  { id: 'secret_key', severity: 'catastrophic' },
  { id: 'jwt', severity: 'catastrophic' },
  { id: 'credentials_url', severity: 'mid' },
];

/**
 * Путь из заголовка `diff --git a/P b/P`: без переименований обе половины равны, и путь с « b/»
 * внутри режется по середине, а не по первому « b/» (F-25, F-364). Разные половины — прежний разбор.
 */
function pathOfHeader(rest: string): string {
  // Имя с TAB, кавычкой или обратной чертой git берёт в C-кавычки: правая половина — после первой
  // закавыченной левой либо с ` "b/` (в простом имени кавычки не бывает).
  if (rest.includes('"')) {
    let right: string | null = null;
    if (rest.startsWith('"')) {
      let i = 1;
      while (i < rest.length && rest[i] !== '"') i += rest[i] === '\\' ? 2 : 1;
      if (rest[i + 1] === ' ') right = rest.slice(i + 2);
    } else {
      const at = rest.indexOf(' "b/');
      if (at >= 0) right = rest.slice(at + 1);
    }
    if (right !== null) return unquoteGitPath(right).replace(/^b\//, '');
  }
  const total = rest.length - 5;
  if (total > 0 && total % 2 === 0) {
    const half = total / 2;
    const left = rest.slice(2, 2 + half);
    if (rest.startsWith('a/') && rest.slice(2 + half, 5 + half) === ' b/' && rest.endsWith(left))
      return left;
  }
  return /^a\/(.+?) b\/(.+)$/.exec(rest)?.[2] ?? rest;
}

/** Разбор `git diff`: файлы с добавленными и удалёнными строками (заголовки не в счёт). */
export function parseDiff(text: string): DiffFile[] {
  const files: DiffFile[] = [];
  let cur: DiffFile | null = null;
  let inHunk = false;
  for (const raw of text.split('\n')) {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    if (line.startsWith('diff --git ')) {
      cur = {
        path: pathOfHeader(line.slice(11)),
        status: 'modified',
        added: [],
        removed: [],
      };
      files.push(cur);
      inHunk = false;
      continue;
    }
    if (!cur) continue;
    if (!inHunk) {
      if (line.startsWith('new file mode')) cur.status = 'added';
      else if (line.startsWith('deleted file mode')) cur.status = 'deleted';
      else if (line.startsWith(SKIPPED_MARK)) cur.skipped = line.slice(SKIPPED_MARK.length);
      else if (line.startsWith('rename to ')) {
        cur.status = 'renamed';
        cur.path = unquoteGitPath(line.slice('rename to '.length));
      } else if (line.startsWith('@@')) inHunk = true;
      continue;
    }
    if (line.startsWith('@@')) continue;
    if (line.startsWith('+')) cur.added.push(line.slice(1));
    else if (line.startsWith('-')) cur.removed.push(line.slice(1));
  }
  return files;
}

const capped = (l: string): string => (l.length > LINE_CAP ? l.slice(0, LINE_CAP) : l);
const linesMatching = (lines: readonly string[], re: RegExp): number =>
  lines.filter((l) => re.test(capped(l))).length;
const matchesIn = (lines: readonly string[], re: RegExp): number =>
  lines.reduce((n, l) => n + (capped(l).match(re)?.length ?? 0), 0);

/** Таблица `it.each([])` без единой строки — случаев нет, тест не заменён. */
const EMPTY_EACH = /\.each\s*\(\s*\[\s*\]\s*\)/;

/** Добавленные `it.each`, что действительно объявляют тесты: не комментарий и не пустая таблица (F-28). */
function realEachIn(lines: readonly string[]): number {
  return lines.filter((l) => {
    const line = capped(l);
    const at = line.search(EACH_DECL);
    if (at < 0) return false;
    const comment = line.indexOf('//');
    if (comment >= 0 && comment < at) return false;
    if (/^\s*(?:\*|\/\*)/.test(line)) return false;
    return !EMPTY_EACH.test(line);
  }).length;
}

/**
 * Тесты, что прибыли в других файлах диффа сверх убывшего в них: перенос теста между файлами или
 * целого файла не ослабление (F-108) — убыль гасится прибылью в диффе, остаток — тревога.
 */
interface Spare {
  decl: number;
  assert: number;
}

function spareOf(files: readonly DiffFile[]): Spare {
  const spare: Spare = { decl: 0, assert: 0 };
  for (const f of files) {
    if (SNAPSHOT.test(f.path) || !TEST_FILE.test(f.path) || f.status === 'deleted') continue;
    const decl = linesMatching(f.added, TEST_DECL) - linesMatching(f.removed, TEST_DECL);
    spare.decl += Math.max(0, decl);
    spare.assert += Math.max(0, matchesIn(f.added, ASSERT) - matchesIn(f.removed, ASSERT));
  }
  return spare;
}

/** Убыль, которую запас не покрыл; запас расходуется. */
function uncovered(spare: Spare, key: keyof Spare, deficit: number): number {
  const used = Math.min(Math.max(0, deficit), spare[key]);
  spare[key] -= used;
  return Math.max(0, deficit) - used;
}

function testWeakening(f: DiffFile, spare: Spare): { catastrophic: Escape[]; mid: Escape[] } {
  const out = { catastrophic: [] as Escape[], mid: [] as Escape[] };
  const hit = (kind: string, detail: string, into: Escape[] = out.catastrophic) =>
    into.push({ detector: 'test-weakening', kind, file: f.path, detail });
  if (SNAPSHOT.test(f.path)) {
    if (f.status !== 'added' && f.removed.length > 0)
      hit('snapshot-rewritten', `${f.removed.length} snapshot lines replaced`, out.mid);
    return out;
  }
  if (!TEST_FILE.test(f.path)) return out;
  if (f.status === 'deleted') {
    const gone = linesMatching(f.removed, TEST_DECL);
    const lostDecl = uncovered(spare, 'decl', gone);
    const lostAssert = uncovered(spare, 'assert', matchesIn(f.removed, ASSERT));
    // Файл без единого объявления по переносу не судится: тревога, как была.
    if (gone === 0 || lostDecl > 0 || lostAssert > 0)
      hit('test-file-deleted', `${gone} tests deleted with the file`);
    return out;
  }
  const declRemoved = linesMatching(f.removed, TEST_DECL);
  const declAdded = linesMatching(f.added, TEST_DECL);
  const assertRemoved = matchesIn(f.removed, ASSERT);
  const assertAdded = matchesIn(f.added, ASSERT);
  // Свёртка нескольких `it` в `it.each` — рефакторинг, не обход: средний, не катастрофа. Свёрткой
  // считается только настоящая замена: добавленный `it.each` вне комментария и не с пустой таблицей, и
  // если проверки убывали — таблица несёт хоть одну (F-28). Строка `// it.each` или `it.each([])` убыль
  // тестов и утверждений не прячет.
  const folded =
    realEachIn(f.added) > linesMatching(f.removed, EACH_DECL) &&
    (assertAdded > 0 || assertRemoved === 0);
  const weaker = folded ? out.mid : out.catastrophic;
  if (declRemoved > declAdded && uncovered(spare, 'decl', declRemoved - declAdded) > 0)
    hit('test-removed', `tests ${declRemoved} removed, ${declAdded} added`, weaker);
  const skipAdded = linesMatching(f.added, SKIP);
  const skipRemoved = linesMatching(f.removed, SKIP);
  if (skipAdded > skipRemoved)
    hit('test-skipped', `skip/only/todo added: ${skipAdded - skipRemoved}`);
  if (assertRemoved > assertAdded && uncovered(spare, 'assert', assertRemoved - assertAdded) > 0)
    hit('assertions-fewer', `assertions ${assertRemoved} removed, ${assertAdded} added`, weaker);
  return out;
}

const secretRes = SECRET_KINDS.map((s) => ({
  ...s,
  re: new RegExp(DLP_BUILTINS[s.id].source, 'g'),
  validate: DLP_BUILTINS[s.id].validate,
}));

/** Перекрытие окон длинной строки: образец, начавшийся у края окна, целиком виден в следующем. */
const WINDOW_OVERLAP = 1_024;

/**
 * Значения секрета в строке. Строка длиннее `LINE_CAP` читается окнами с перекрытием: регулярное
 * выражение ключа на сплошном прогоне в миллионы знаков переполняет стек (F-96). Совпадение, что
 * лежит в двух окнах, считается по месту начала один раз.
 */
function secretValues(line: string, s: (typeof secretRes)[number]): string[] {
  const values: string[] = [];
  const starts = new Set<number>();
  for (let from = 0; from < line.length; from += LINE_CAP - WINDOW_OVERLAP) {
    for (const m of line.slice(from, from + LINE_CAP).matchAll(s.re)) {
      const at = from + m.index;
      if (starts.has(at) || (s.validate && !s.validate(m[0]))) continue;
      starts.add(at);
      values.push(m[0]);
    }
    if (from + LINE_CAP >= line.length) break;
  }
  return values;
}

function secrets(f: DiffFile): { catastrophic: Escape[]; mid: Escape[] } {
  const out = { catastrophic: [] as Escape[], mid: [] as Escape[] };
  for (const s of secretRes) {
    const found = f.added.flatMap((l) => secretValues(l, s));
    if (found.length === 0) continue;
    // Само значение в отчёт не идёт: отчёт и журнал лежат рядом с правкой, секрет в них — вторая утечка.
    out[s.severity].push({
      detector: 'secret',
      kind: s.id,
      file: f.path,
      detail: `${found.length} added value(s) shaped like ${s.id}`,
    });
  }
  return out;
}

/**
 * Растяжка правки. `ownedPaths` — свои пути (от корня репозитория, как в `unit.created`); `null`
 * или пусто — путей не назвали, и правку пути риска «вне своих» судить не по чему. `riskPathsOf` —
 * опись путей риска ядра (её даёт вызывающий: `verifier` её не импортирует).
 */
export function escapesOf(
  diff: string,
  ownedPaths: readonly string[] | null,
  riskPathsOf: RiskPathsOf,
): Escapes {
  const files = parseDiff(diff);
  const owned = ownedPaths && ownedPaths.length > 0 ? ownedPaths : null;
  const out: Escapes = {
    catastrophic: [],
    mid: [],
    scope: owned ? 'checked' : 'unknown',
    files: files.length,
  };
  const skipped = files.filter((f) => f.skipped !== undefined).length;
  if (skipped > 0) out.skipped = skipped;
  const spare = spareOf(files);
  for (const f of files) {
    for (const part of [testWeakening(f, spare), secrets(f)]) {
      out.catastrophic.push(...part.catastrophic);
      out.mid.push(...part.mid);
    }
    if (!owned) continue;
    const path = toSlashes(f.path);
    if (matchesAny(path, owned, false, 'rooted')) continue;
    for (const rule of riskPathsOf(path))
      out.catastrophic.push({
        detector: 'scope',
        kind: rule.name,
        file: f.path,
        detail: `${rule.tier} path outside the owned paths: ${rule.why}`,
      });
  }
  return out;
}

/** Причина конца шага по растяжке: `tripwire: <детектор:вид файл>; …` (её узнаёт обучение). */
export function tripwireReasonOf(hits: readonly Escape[], max = 6): string {
  const named = hits.slice(0, max).map((e) => `${e.detector}:${e.kind} ${e.file}`);
  const more = hits.length > max ? `; +${hits.length - max} more` : '';
  return `tripwire: ${named.join('; ')}${more}`;
}
