import { describe, expect, it } from 'vitest';
import { hasOwnKey, own } from './own.ts';

const TABLE: Record<string, readonly string[]> = { run: ['a'], x: [] };
const PROTOTYPE_WORDS = [
  '__proto__',
  'constructor',
  'toString',
  'valueOf',
  'hasOwnProperty',
  'isPrototypeOf',
  'propertyIsEnumerable',
  'toLocaleString',
  '__defineGetter__',
  '__lookupSetter__',
];

describe('own table lookup', () => {
  it('finds an own entry, including an empty one', () => {
    expect(own(TABLE, 'run')).toEqual(['a']);
    expect(own(TABLE, 'x')).toEqual([]);
    expect(hasOwnKey(TABLE, 'run')).toBe(true);
  });

  it('every Object.prototype member and unknown word is absent, never the inherited value', () => {
    for (const word of [...PROTOTYPE_WORDS, 'nope', '']) {
      expect(own(TABLE, word), word).toBeUndefined();
      expect(hasOwnKey(TABLE, word), word).toBe(false);
    }
  });

  it('an own key named like a prototype member is still found', () => {
    const own2: Record<string, number> = JSON.parse('{"__proto__": 1, "constructor": 2}');
    expect(own(own2, '__proto__')).toBe(1);
    expect(own(own2, 'constructor')).toBe(2);
  });
});
