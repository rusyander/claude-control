import { describe, expect, it } from 'vitest';
import { mutateLine } from './derive.ts';

/**
 * Каждый оператор мутанта из диффа (F-114): одна смысловая инверсия на оператор. Прежние тесты
 * закрепляли отбор строк и несколько операторов; откат пары `&&` / `||` оставлял набор зелёным.
 */

describe('verifier/mutate derive: every operator inverts to its pair', () => {
  it.each([
    ['ok = a === b;', 'ok = a !== b;'],
    ['ok = a !== b;', 'ok = a === b;'],
    ['ok = a == b', 'ok = a != b'],
    ['ok = a != b', 'ok = a == b'],
    ['ok = a <= b;', 'ok = a < b;'],
    ['ok = a >= b;', 'ok = a > b;'],
    ['ok = a < b;', 'ok = a <= b;'],
    ['ok = a > b;', 'ok = a >= b;'],
    ['ok = a && b;', 'ok = a || b;'],
    ['ok = a || b;', 'ok = a && b;'],
    ['const on = true;', 'const on = false;'],
    ['const on = false;', 'const on = true;'],
    ['total = a + b;', 'total = a - b;'],
    ['total = a - b;', 'total = a + b;'],
  ])('%s -> %s', (line, mutated) => {
    expect(mutateLine(line)).toBe(mutated);
  });

  it('the words of Python are operators there and names in JS or TS', () => {
    expect(mutateLine('if ready and fallback:')).toBe('if ready or fallback:');
    expect(mutateLine('if ready or fallback:')).toBe('if ready and fallback:');
    expect(mutateLine('if not done:')).toBe('if done:');
    expect(mutateLine('if ready and fallback:', { jsOnly: true })).toBeNull();
  });

  it('F-358 a Python hash comment is not mutated when the file takes hash comments; the code before it is', () => {
    expect(mutateLine('x = 5 # a - b', { hashComments: true })).toBeNull();
    expect(mutateLine('ok = a == b # a - b', { hashComments: true })).toBe('ok = a != b # a - b');
    // Решётка в строке — не комментарий.
    expect(mutateLine("s = '#' + t", { hashComments: true })).toBe("s = '#' - t");
    // Без признака (JS/TS: приватное поле `#x`) решётка ничего не прячет.
    expect(mutateLine('x = this.#a - b')).toBe('x = this.#a + b');
  });
});
