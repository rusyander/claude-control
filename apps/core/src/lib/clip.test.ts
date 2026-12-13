import { describe, expect, it } from 'vitest';
import { clip, clipBytes } from './clip.ts';

const bytes = (s: string): number => Buffer.byteLength(s, 'utf8');

describe('clip', () => {
  it('a text within the limit is returned as is; one over it ends with … and is exactly max long', () => {
    expect(clip('abc', 3)).toBe('abc');
    expect(clip('abcd', 3)).toBe('ab…');
    expect(clip('x'.repeat(500), 160)).toHaveLength(160);
    expect(clip('x'.repeat(500), 160).endsWith('…')).toBe(true);
  });

  it('a limit of 1 or less leaves only the ellipsis, never a negative slice', () => {
    expect(clip('abc', 1)).toBe('…');
    expect(clip('abc', 0)).toBe('…');
  });
});

describe('clipBytes', () => {
  it('a text that fits the byte limit exactly is returned as is', () => {
    expect(clipBytes('abcdef', 6)).toBe('abcdef');
    expect(clipBytes('привет', 12)).toBe('привет');
  });

  it('cyrillic counts two bytes per letter and the 3-byte ellipsis is inside the limit', () => {
    const out = clipBytes('привет мир', 10);
    // 10 − 3 байта «…» = 7 → три буквы (6 байт), четвёртая не влезает
    expect(out).toBe('при…');
    expect(bytes(out)).toBeLessThanOrEqual(10);
  });

  it('an ascii text over the limit is cut so that the result is exactly maxBytes long', () => {
    const out = clipBytes('x'.repeat(100), 20);
    expect(out).toBe(`${'x'.repeat(17)}…`);
    expect(bytes(out)).toBe(20);
  });

  it('an emoji (surrogate pair, 4 bytes) is never split into a lone half', () => {
    const out = clipBytes('ab😀cdef', 8);
    // room = 5: «ab» (2) + 😀 (4) = 6 > 5 — смайл целиком уходит, половинки не остаётся
    expect(out).toBe('ab…');
    expect(out).not.toMatch(/[\uD800-\uDFFF]/);
    // room = 6: «ab» + 😀 ровно влезают
    expect(clipBytes('ab😀cdef', 9)).toBe('ab😀…');
  });

  it('room below the 3-byte ellipsis leaves an empty string, not a negative cut', () => {
    expect(clipBytes('abcdef', 2)).toBe('');
    expect(clipBytes('abcdef', 0)).toBe('');
    expect(clipBytes('abcdef', 3)).toBe('…');
  });
});
