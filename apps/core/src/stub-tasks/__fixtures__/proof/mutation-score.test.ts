import { describe, expect, it } from 'vitest';
import { addedLines, planMutants } from './mutation-score.ts';

/**
 * План мутантов прогона доказательства (P3): из диффа `-U0` — только добавленные строки кода, не
 * тесты и не комментарии, по кругу между файлами, не больше лимита.
 */

const DIFF = [
  'diff --git a/src/sum.ts b/src/sum.ts',
  '--- a/src/sum.ts',
  '+++ b/src/sum.ts',
  '@@ -3,0 +4,3 @@ export',
  '+  // keep a + b here',
  '+  if (a === 0) return b;',
  '+  return a + b;',
  'diff --git a/src/sum.test.ts b/src/sum.test.ts',
  '--- a/src/sum.test.ts',
  '+++ b/src/sum.test.ts',
  '@@ -1,0 +2 @@',
  '+  expect(sum(1, 2) === 3).toBe(true);',
  'diff --git a/pkg/calc.py b/pkg/calc.py',
  '--- a/pkg/calc.py',
  '+++ b/pkg/calc.py',
  '@@ -10 +10 @@',
  '-    return x',
  '+    return x if x > 0 else not y',
  'diff --git a/gone.ts b/gone.ts',
  '--- a/gone.ts',
  '+++ /dev/null',
  '@@ -1 +0,0 @@',
  '-const gone = true;',
].join('\n');

describe('mutation score plan (P3)', () => {
  it('reads added lines with their numbers in the new file, deletions skipped', () => {
    expect(addedLines(DIFF)).toEqual([
      { file: 'src/sum.ts', line: 4, text: '  // keep a + b here' },
      { file: 'src/sum.ts', line: 5, text: '  if (a === 0) return b;' },
      { file: 'src/sum.ts', line: 6, text: '  return a + b;' },
      { file: 'src/sum.test.ts', line: 2, text: '  expect(sum(1, 2) === 3).toBe(true);' },
      { file: 'pkg/calc.py', line: 10, text: '    return x if x > 0 else not y' },
    ]);
  });

  it('mutates code lines only, round-robin across files, first operator of the line', () => {
    expect(planMutants(addedLines(DIFF))).toEqual([
      {
        file: 'src/sum.ts',
        line: 5,
        from: '  if (a === 0) return b;',
        to: '  if (a !== 0) return b;',
      },
      {
        file: 'pkg/calc.py',
        line: 10,
        from: '    return x if x > 0 else not y',
        to: '    return x if x >= 0 else not y',
      },
      { file: 'src/sum.ts', line: 6, from: '  return a + b;', to: '  return a - b;' },
    ]);
  });

  it('stops at the cap', () => {
    expect(planMutants(addedLines(DIFF), 2)).toHaveLength(2);
  });

  it('a python # tail is a comment: an operator only there makes no mutant (F-358)', () => {
    const text = '    done(x)  # while a > b';
    expect(planMutants([{ file: 'pkg/calc.py', line: 3, text }])).toEqual([]);
    // Вне python «#» не комментарий: тот же текст в ts даёт мутант.
    expect(planMutants([{ file: 'src/calc.ts', line: 3, text }])).toHaveLength(1);
  });
});
