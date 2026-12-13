import { describe, expect, it } from 'vitest';
import { lowerSameLength } from './lower-same-length.ts';

describe('lowerSameLength', () => {
  it('lowers letters, keeps the length, and leaves a length-changing letter (İ) as it is', () => {
    expect(lowerSameLength('C:\\Users\\Ünal')).toBe('c:\\users\\ünal');
    for (const s of ['İ', 'İSTANBUL', 'a İ b', '😀AB'])
      expect({ s, len: lowerSameLength(s).length }).toEqual({ s, len: s.length });
    expect(lowerSameLength('İ')).toBe('İ');
  });

  it('another case of the same path with İ in it is the same string; the decomposed lowercase is another name', () => {
    expect(lowerSameLength('C:\\Users\\İVAN')).toBe(lowerSameLength('c:\\users\\İvan'));
    expect(lowerSameLength('C:\\Users\\İVAN')).not.toBe(lowerSameLength('c:\\users\\i\u0307van'));
  });
});
