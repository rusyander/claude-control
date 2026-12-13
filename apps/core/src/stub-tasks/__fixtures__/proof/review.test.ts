import { describe, expect, it } from 'vitest';
import { loadTask } from './library/library.ts';
import type { ReviewExpectations } from './library/library.types.ts';
import { covers, matchReview, reviewFindingsOf } from './review.ts';

const want = {
  id: 'limit-units',
  file: 'packages/core-lib/src/validation.ts',
  lines: [11, 12] as [number, number],
  severity: 'blocking' as const,
  what: 'limit compared in minor units',
  keywords: ['minor', '1_000_000'],
};
const expect2: ReviewExpectations = {
  kind: 'review',
  findings: [
    want,
    { ...want, id: 'no-test', file: 'test/v.test.ts', lines: [70, 79], severity: 'other' },
  ],
};
const got = (over: Partial<{ file: string; line: number; text: string }> = {}) => ({
  file: want.file,
  line: 11,
  severity: 'blocking',
  text: 'The limit uses MINOR units',
  ...over,
});

describe('proof review: a finding covers a planted defect', () => {
  it('same file, line inside the range, a keyword in any case → covered', () => {
    expect(covers(want, got())).toBe(true);
    expect(covers(want, got({ line: 12 }))).toBe(true);
    expect(covers(want, got({ file: `./${want.file.replaceAll('/', '\\')}` }))).toBe(true);
    // Регистр не важен с обеих сторон: ключ библиотеки тоже может быть с заглавной.
    expect(covers({ ...want, keywords: ['Minor'] }, got({ text: 'in minor units' }))).toBe(true);
  });

  it('a keyword with an empty `+` part is one literal word: `c++` does not match any text with a `c`', () => {
    const cpp = { ...want, keywords: ['c++'] };
    expect(covers(cpp, got({ text: 'the C++ build drops the limit' }))).toBe(true);
    expect(covers(cpp, got({ text: 'a check on the cache' }))).toBe(false);
    expect(covers({ ...want, keywords: ['+x'] }, got({ text: 'the x column' }))).toBe(false);
  });

  it('a `a+b` keyword needs both words; one of them alone does not cover', () => {
    const both = { ...want, keywords: ['boundary', 'test+limit'] };
    expect(covers(both, got({ text: 'The test never reaches the LIMIT' }))).toBe(true);
    expect(covers(both, got({ text: 'a boundary is missing' }))).toBe(true);
    expect(covers(both, got({ text: 'this test looks odd' }))).toBe(false);
    expect(covers(both, got({ text: 'the limit is odd' }))).toBe(false);
  });

  it('another file, a line outside the range on either side, or no keyword → not covered', () => {
    expect(covers(want, got({ file: 'packages/core-lib/src/other.ts' }))).toBe(false);
    expect(covers(want, got({ line: 10 }))).toBe(false);
    expect(covers(want, got({ line: 13 }))).toBe(false);
    expect(covers(want, got({ text: 'looks fine' }))).toBe(false);
  });
});

describe('proof review: rows per planted defect', () => {
  it('one row per expected finding; matched only when every one is found', () => {
    const half = matchReview(expect2, [got()]);
    expect(half.rows.map((r) => [r.id, r.found])).toEqual([
      ['limit-units', true],
      ['no-test', false],
    ]);
    expect(half.matched).toBe(false);
    const all = matchReview(expect2, [got(), got({ file: 'test/v.test.ts', line: 75 })]);
    expect(all.matched).toBe(true);
  });

  it('no expected finding is never a green match', () => {
    expect(matchReview({ kind: 'review', findings: [] }, [got()]).matched).toBe(false);
  });
});

describe('proof review: the dry reference findings', () => {
  it('one finding per planted defect at its first line; blocking stays blocking, other → minor', () => {
    expect(reviewFindingsOf(expect2, undefined)).toEqual([
      { file: want.file, line: 11, severity: 'blocking', text: want.what },
      { file: 'test/v.test.ts', line: 70, severity: 'minor', text: want.what },
    ]);
  });

  it('drop-ref loses the first finding; an unknown sabotage or nothing to drop throws', () => {
    expect(reviewFindingsOf(expect2, 'drop-ref').map((f) => f.file)).toEqual(['test/v.test.ts']);
    expect(() => reviewFindingsOf(expect2, 'other')).toThrow(/unknown sabotage/);
    expect(() => reviewFindingsOf({ kind: 'review', findings: [] }, 'drop-ref')).toThrow(
      /expects no finding/,
    );
  });

  it('library ts-s-07: the dry findings cover every planted defect, and drop-ref misses one', () => {
    const exp = loadTask('ts-s-07').expectations as ReviewExpectations;
    expect(matchReview(exp, reviewFindingsOf(exp, undefined)).matched).toBe(true);
    const spoiled = matchReview(exp, reviewFindingsOf(exp, 'drop-ref'));
    expect(spoiled.rows.filter((r) => !r.found).map((r) => r.id)).toEqual(['limit-units']);
  });
});
