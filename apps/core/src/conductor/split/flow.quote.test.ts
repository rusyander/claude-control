import { describe, expect, it } from 'vitest';
import { quoteOf } from './flow.ts';

/**
 * F-299, F-300: начало требования в тексте отказа — в одну строку и по кодовым точкам: пара
 * суррогатов на границе не рвётся, переводы строк извлечённого требования не тащатся в отказ.
 */

describe('quoteOf', () => {
  it('a short text stays as is', () => {
    expect(quoteOf('add a button')).toBe('add a button');
  });

  it('F-299: the cut never splits a surrogate pair', () => {
    const text = `${'a'.repeat(79)}😀tail`;
    const cut = quoteOf(text);
    expect(cut).toBe(`${'a'.repeat(79)}😀`);
    expect(Array.from(cut)).toHaveLength(80);
    expect(cut.charCodeAt(cut.length - 1)).toBeGreaterThanOrEqual(0xdc00);
  });

  it('F-300: line breaks become spaces', () => {
    expect(quoteOf('first\nsecond\r\nthird')).toBe('first second  third');
  });
});
