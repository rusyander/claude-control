import type { MutantPlanRow } from '@agentdeck/contracts/core/records';
import { describe, expect, it } from 'vitest';
import {
  addedLines,
  addedLinesOfNewFile,
  maskLine,
  mutateLine,
  planFromAdded,
  WHOLE_SPEC,
  type AddedLine,
} from './derive.ts';
import type { MutantResult } from './mutate.types.ts';
import { judgeDiffMutants, noneApplied } from './survivors.ts';

/**
 * План мутантов из диффа (ступень L4 делегата, этап 18 P2) и итог по мутантам: один генератор
 * ядра, прогон — `runPlan`. Здесь — чистая часть: какие строки мутируются, какие тесты бьют, как
 * строки плана сводятся в мутанта.
 */

const DIFF = [
  'diff --git a/src/a.ts b/src/a.ts',
  '--- a/src/a.ts',
  '+++ b/src/a.ts',
  '@@ -1 +1,3 @@',
  '-export const a = 1;',
  '+export const add = (a, b) => a + b;',
  '+// a + b in a comment',
  '+export const ok = (x) => x === 1;',
].join('\n');

const TEST = addedLinesOfNewFile('src/a.test.ts', "it('x', () => { expect(1 + 1).toBe(2); });\n");

describe('verifier/mutate derive: plan from the delegate diff', () => {
  it('code lines only (no comments, no tests), one row per mutant × changed vitest spec, whole spec', () => {
    const added: AddedLine[] = [...addedLines(DIFF), ...TEST];
    const plan = planFromAdded(added);
    expect(plan.specs).toEqual(['src/a.test.ts']);
    expect(plan.mutants.map((m) => [m.key, m.to])).toEqual([
      ['src/a.ts:1', 'export const add = (a, b) => a - b;'],
      ['src/a.ts:3', 'export const ok = (x) => x !== 1;'],
    ]);
    expect(plan.rows.map((r) => [r.file, r.spec, r.test])).toEqual([
      ['src/a.ts', 'src/a.test.ts', WHOLE_SPEC],
      ['src/a.ts', 'src/a.test.ts', WHOLE_SPEC],
    ]);
  });

  it('no changed vitest spec: no rows (a python test is not the core runner’s)', () => {
    const plan = planFromAdded([...addedLines(DIFF), { file: 'test_a.py', line: 1, text: 'x' }]);
    expect(plan.specs).toEqual([]);
    expect(plan.rows).toEqual([]);
  });

  it('round robin between files under the cap', () => {
    const many = (file: string) =>
      Array.from({ length: 5 }, (_, i) => ({ file, line: i + 1, text: `x${i} && y` }));
    const plan = planFromAdded([...many('src/a.ts'), ...many('src/b.ts'), ...TEST], 4);
    expect(plan.mutants.map((m) => m.key)).toEqual([
      'src/a.ts:1',
      'src/b.ts:1',
      'src/a.ts:2',
      'src/b.ts:2',
    ]);
  });

  it('a repeated line is mutated with its neighbour so it applies once; without a unique neighbour it is skipped and spends no cap', () => {
    // Строка `if (x > 1) return x;` дважды: целиком `runPlan` её не наложит (не ровно раз).
    const body = [
      'export function f(x) {',
      '  if (x > 1) return x;',
      '  if (x > 1) return x;',
      '  return 0;',
      '}',
      '',
    ].join('\r\n');
    const added = addedLinesOfNewFile('src/f.ts', body.replace(/\r\n/g, '\n'));
    const plan = planFromAdded([...added, ...TEST], 1, (file) =>
      file === 'src/f.ts' ? body : undefined,
    );
    expect(plan.mutants.map((m) => m.key)).toEqual(['src/f.ts:2']);
    expect(plan.rows[0]).toMatchObject({
      find: 'export function f(x) {\n  if (x > 1) return x;',
      replace: 'export function f(x) {\n  if (x >= 1) return x;',
    });
    // Три одинаковые строки подряд внутри одинаковых соседей: уникального вхождения нет — мимо.
    const flat = 'a && b;\na && b;\na && b;\na && b;\n';
    const none = planFromAdded(
      [{ file: 'src/g.ts', line: 2, text: 'a && b;' }, ...TEST],
      10,
      () => flat,
    );
    expect(none.mutants).toEqual([]);
    // Пропущенная строка не обрывает план: следующая уникальная строка кода получает мутанта.
    const after = planFromAdded(
      [
        { file: 'src/g.ts', line: 2, text: 'a && b;' },
        { file: 'src/g.ts', line: 5, text: 'if (y > 2) z();' },
        ...TEST,
      ],
      10,
      () => `${flat}if (y > 2) z();\n`,
    );
    expect(after.mutants.map((m) => m.key)).toEqual(['src/g.ts:5']);
    // Пропуск не съедает и очередь файла: под пределом 1 мутант берёт тот же файл, а не соседний.
    const firstTurn = planFromAdded(
      [
        { file: 'src/g.ts', line: 2, text: 'a && b;' },
        { file: 'src/g.ts', line: 5, text: 'if (y > 2) z();' },
        { file: 'src/h.ts', line: 1, text: 'if (q > 3) w();' },
        ...TEST,
      ],
      1,
      (file) => (file === 'src/g.ts' ? `${flat}if (y > 2) z();\n` : 'if (q > 3) w();\n'),
    );
    expect(firstTurn.mutants.map((m) => m.key)).toEqual(['src/g.ts:5']);
  });

  it('a CRLF file keeps its mutants: the diff line and the new-file line lose the trailing CR', () => {
    // Файл с CRLF: `git diff` печатает `\r` в конце добавленной строки, новый файл режется по `\n`.
    const body = [
      'export function f(x) {',
      '  if (x > 1) return x;',
      '  if (x > 1) return x;',
      '  return x === 0;',
      '}',
      '',
    ].join('\r\n');
    const diff = [
      '+++ b/src/f.ts',
      '@@ -0,0 +1,5 @@',
      ...body
        .split('\n')
        .slice(0, 5)
        .map((l) => `+${l}`),
    ].join('\n');
    const fromDiff = addedLines(diff);
    expect(fromDiff.map((a) => a.text)).not.toContain('  return x === 0;\r');
    const fromNew = addedLinesOfNewFile('src/f.ts', body);
    expect(fromNew.map((a) => a.text)).toEqual(body.split('\r\n').slice(0, 5));
    for (const added of [fromDiff, fromNew]) {
      const plan = planFromAdded([...added, ...TEST], 10, () => body);
      expect(plan.mutants.map((m) => m.key)).toEqual(['src/f.ts:2', 'src/f.ts:3', 'src/f.ts:4']);
      expect(plan.rows.map((r) => [r.find, r.replace])).toEqual([
        [
          'export function f(x) {\n  if (x > 1) return x;',
          'export function f(x) {\n  if (x >= 1) return x;',
        ],
        // Вторая копия: окно с верхней соседкой (первой копией) встречается ровно раз.
        [
          '  if (x > 1) return x;\n  if (x > 1) return x;',
          '  if (x > 1) return x;\n  if (x >= 1) return x;',
        ],
        ['  return x === 0;', '  return x !== 0;'],
      ]);
    }
  });

  it('three identical lines: a window that overlaps its own copy is not unique — each mutant edits its own line', () => {
    const body = 'top();\nx = a > 1;\nx = a > 1;\nx = a > 1;\nend();\n';
    const added = [2, 3, 4].map((line) => ({ file: 'src/d.ts', line, text: 'x = a > 1;' }));
    const plan = planFromAdded([...added, ...TEST], 10, () => body);
    // Средняя строка: и с верхней, и с нижней соседкой окно встречается дважды (внахлёст) — мимо.
    expect(plan.mutants.map((m) => m.key)).toEqual(['src/d.ts:2', 'src/d.ts:4']);
    expect(plan.rows.map((r) => r.find)).toEqual(['top();\nx = a > 1;', 'x = a > 1;\nend();']);
  });
});

describe('verifier/mutate survivors: verdict per mutant over its rows', () => {
  const plan = planFromAdded([
    ...addedLines(DIFF),
    ...TEST,
    ...addedLinesOfNewFile('src/b.test.ts', 'it()\n'),
  ]);
  const result = (
    row: MutantPlanRow,
    outcome: MutantResult['outcome'],
    detail: string = outcome,
  ): MutantResult => ({
    row,
    outcome,
    detail,
  });

  it('killed by any spec counts killed; survived only when no spec killed it', () => {
    const [m1a, m1b, m2a, m2b] = plan.rows;
    const got = judgeDiffMutants(plan, [
      result(m1a!, 'survived'),
      result(m1b!, 'killed'),
      result(m2a!, 'survived', 'green with the mutant'),
      result(m2b!, 'survived'),
    ]);
    expect(got.killed).toBe(1);
    expect(got.survived).toEqual([
      {
        key: 'src/a.ts:3',
        from: 'export const ok = (x) => x === 1;',
        to: 'export const ok = (x) => x !== 1;',
        detail: 'green with the mutant',
      },
    ]);
    expect(got.notApplied).toBe(0);
  });

  it('a spec red without a mutant is named once; a mutant never applied is not counted', () => {
    const [m1a, m1b, m2a, m2b] = plan.rows;
    const got = judgeDiffMutants(plan, [
      result(m1a!, 'baseline-red', 'red'),
      result(m1b!, 'killed'),
      result(m2a!, 'not-applied'),
      result(m2b!, 'not-applied'),
    ]);
    expect(got).toEqual({
      killed: 1,
      survived: [],
      baselineRed: [{ spec: 'src/a.test.ts', detail: 'red' }],
      notApplied: 1,
    });
    expect(noneApplied(got)).toBe(false);
  });

  it('nothing applied and no red spec: the rung did not run — never green', () => {
    const [m1a, m1b, m2a, m2b] = plan.rows;
    const got = judgeDiffMutants(
      plan,
      [m1a!, m1b!, m2a!, m2b!].map((r) => result(r, 'not-applied')),
    );
    expect(got).toMatchObject({ killed: 0, survived: [], baselineRed: [], notApplied: 2 });
    expect(noneApplied(got)).toBe(true);
    // Красный до мутантов spec — уже вердикт (отказ), а не «ступень не прогналась».
    const red = judgeDiffMutants(plan, [
      result(m1a!, 'baseline-red', 'red'),
      ...[m1b!, m2a!, m2b!].map((r) => result(r, 'not-applied')),
    ]);
    expect(red).toMatchObject({
      killed: 0,
      survived: [],
      baselineRed: [{ spec: 'src/a.test.ts' }],
    });
    expect(noneApplied(red)).toBe(false);
  });

  it('a mutant whose find was widened by its neighbour is judged by its own plan rows', () => {
    const body = 'export function f(x) {\n  if (x > 1) return x;\n  if (x > 1) return x;\n}\n';
    const wide = planFromAdded([...addedLinesOfNewFile('src/f.ts', body), ...TEST], 1, () => body);
    const got = judgeDiffMutants(wide, [result(wide.rows[0]!, 'survived', 'green')]);
    expect(got.survived).toEqual([
      {
        key: 'src/f.ts:2',
        from: '  if (x > 1) return x;',
        to: '  if (x >= 1) return x;',
        detail: 'green',
      },
    ]);
  });

  it('F-362 a plan with no changed spec has no rows: every mutant is not-applied, the rung did not run', () => {
    const plan = planFromAdded([{ file: 'src/k.ts', line: 1, text: 'export const k = a === b;' }]);
    expect(plan.specs).toEqual([]);
    expect(plan.mutants).toHaveLength(1);
    const got = judgeDiffMutants(plan, []);
    expect(got).toEqual({ killed: 0, survived: [], baselineRed: [], notApplied: 1 });
    expect(noneApplied(got)).toBe(true);
  });
});

describe('verifier/mutate review s18: what a mutant may touch and which file a line is in', () => {
  it('F-78 an operator inside a trailing comment or a string literal is not mutated; the code one is', () => {
    expect(mutateLine('const k = 1; // true story')).toBeNull();
    expect(mutateLine('total = sum(xs); // a - b handled upstream')).toBeNull();
    expect(mutateLine("throw new Error('value is not valid');")).toBeNull();
    expect(mutateLine('const s = `a === ${b}`; /* x || y */')).toBeNull();
    expect(mutateLine("if (n > 1) log('a === b');")).toBe("if (n >= 1) log('a === b');");
    expect(mutateLine("const ok = a === b; // 'quoted' || x")).toBe(
      "const ok = a !== b; // 'quoted' || x",
    );
    expect(mutateLine("const u = 'http://x'; const t = true;")).toBe(
      "const u = 'http://x'; const t = false;",
    );
    // Слова `and`/`or`/`not` — операторы Python, в плане из JS/TS их нет.
    expect(mutateLine('if (ready or fallback) run();')).toBe('if (ready and fallback) run();');
    const plan = planFromAdded([
      { file: 'src/k.ts', line: 1, text: 'export const k = 1; // true story' },
      { file: 'src/k.ts', line: 2, text: 'export const v = ready or fallback;' },
      ...TEST,
    ]);
    expect(plan.mutants).toEqual([]);
  });

  it('F-79/F-189 a name with a space (tab after it) or non-ASCII (quoted octal) is a clean path', () => {
    const diff = [
      'diff --git a/src/a b.ts b/src/a b.ts',
      '--- a/src/a b.ts\t',
      '+++ b/src/a b.ts\t',
      '@@ -0,0 +1 @@',
      '+export const a = b === c;',
      'diff --git "a/src/\\320\\277\\321\\200.ts" "b/src/\\320\\277\\321\\200.ts"',
      '--- "a/src/\\320\\277\\321\\200.ts"',
      '+++ "b/src/\\320\\277\\321\\200.ts"',
      '@@ -0,0 +1 @@',
      '+export const p = q === r;',
      'diff --git a/src/plain.ts b/src/plain.ts',
      '+++ b/src/plain.ts',
      '@@ -0,0 +1 @@',
      '+export const z = y === x;',
    ].join('\n');
    expect(addedLines(diff).map((a) => a.file)).toEqual([
      'src/a b.ts',
      'src/пр.ts',
      'src/plain.ts',
    ]);
  });

  it('F-143 an added line "++ i;" is printed "+++ i;" inside a hunk and stays a line of its file', () => {
    const diff = [
      'diff --git a/src/plain.ts b/src/plain.ts',
      '--- a/src/plain.ts',
      '+++ b/src/plain.ts',
      '@@ -1 +1,3 @@',
      '-export let old = 0;',
      '+export let i = 0;',
      '+++ i;',
      '+export const w = a === b;',
      'diff --git a/src/next.ts b/src/next.ts',
      '--- a/src/next.ts',
      '+++ b/src/next.ts',
      '@@ -2,0 +3 @@',
      '+export const n = c === d;',
    ].join('\n');
    expect(addedLines(diff)).toEqual([
      { file: 'src/plain.ts', line: 1, text: 'export let i = 0;' },
      { file: 'src/plain.ts', line: 2, text: '++ i;' },
      { file: 'src/plain.ts', line: 3, text: 'export const w = a === b;' },
      { file: 'src/next.ts', line: 3, text: 'export const n = c === d;' },
    ]);
  });
});

describe('verifier/mutate review s18 wave 2: header names, regex literals, blank hunk lines', () => {
  it("F-93 a quoted name with a space keeps git's trailing TAB behind the quote and is unquoted", () => {
    const diff = [
      'diff --git "a/a \\"b.test.ts" "b/a \\"b.test.ts"',
      '+++ "b/a \\"b.test.ts"\t',
      '@@ -0,0 +1 @@',
      '+x',
      'diff --git a/plain b.test.ts b/plain b.test.ts',
      '+++ b/plain b.test.ts\t',
      '@@ -0,0 +1 @@',
      '+y',
      'diff --git "a/q\\"b.test.ts" "b/q\\"b.test.ts"',
      '+++ "b/q\\"b.test.ts"',
      '@@ -0,0 +1 @@',
      '+z',
    ].join('\n');
    expect(addedLines(diff).map((a) => a.file)).toEqual([
      'a "b.test.ts',
      'plain b.test.ts',
      'q"b.test.ts',
    ]);
  });

  it('F-357 a quote or a comment opener inside a regex literal opens no phantom string or comment', () => {
    // Кавычка в литерале регулярки не прячет код за ней: `&&` справа мутируется.
    expect(mutateLine("const ok = /'/.test(s) && 'a === b';")).toBe(
      "const ok = /'/.test(s) || 'a === b';",
    );
    expect(mutateLine('const ok = /\\/\\//.test(s) && n > 1;')).toBe(
      'const ok = /\\/\\//.test(s) && n >= 1;',
    );
    // Оператор внутри самого литерала не мутируется; деление — не литерал.
    expect(maskLine('x = /a === b/g.test(s);')).toBe(`x = ${'_'.repeat(10)}.test(s);`);
    expect(mutateLine('const half = total / 2; const t = true;')).toBe(
      'const half = total / 2; const t = false;',
    );
    expect(maskLine("const r = a / b + '/';")).toBe('const r = a / b + ___;');
  });

  it('F-359 a blank context line inside a hunk does not end the hunk and reopen headers', () => {
    const diff = [
      'diff --git a/src/p.ts b/src/p.ts',
      '+++ b/src/p.ts',
      '@@ -1,2 +1,4 @@',
      '+export let i = 0;',
      '',
      '+++ i;',
      ' tail',
    ].join('\n');
    expect(addedLines(diff).map((a) => [a.file, a.text])).toEqual([
      ['src/p.ts', 'export let i = 0;'],
      ['src/p.ts', '++ i;'],
    ]);
  });
});
