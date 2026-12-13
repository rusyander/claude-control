import { SECRET_MASK } from '@agentdeck/dlp/secret-mask';
import { describe, expect, it } from 'vitest';
import { KNOWN_MIN, maskGrowthMax, maskSink } from './sinks.ts';

/**
 * Прирост текста от маски по значению (F-75): корзины с чужим текстом держат запас по наибольшему
 * приросту, а не по плоской цифре. Оценка меряется настоящей маской: текст целиком из значения
 * минимальной длины — худший случай, прирост на нём равен оценке.
 */

const bytes = (s: string) => Buffer.byteLength(s, 'utf8');

describe('F-75 maskGrowthMax', () => {
  it('is the mask length minus the minimal value per occurrence, as many occurrences as fit', () => {
    const mask = bytes(SECRET_MASK);
    expect(maskGrowthMax(0)).toBe(0);
    expect(maskGrowthMax(KNOWN_MIN - 1)).toBe(0);
    expect(maskGrowthMax(KNOWN_MIN)).toBe(mask - KNOWN_MIN);
    expect(maskGrowthMax(KNOWN_MIN * 100 + 7)).toBe(100 * (mask - KNOWN_MIN));
    // Числа из условия, не из формулы: маска — шесть точек по три байта (18), порог — восемь знаков.
    expect(mask).toBe(18);
    expect(KNOWN_MIN).toBe(8);
    expect(maskGrowthMax(8)).toBe(10);
    expect(maskGrowthMax(800)).toBe(1000);
    expect(maskGrowthMax(807)).toBe(1000);
  });

  it('holds on the real mask: text made of the shortest known value grows exactly by the estimate', () => {
    const secret = 'abcdefgh';
    expect(secret.length).toBe(KNOWN_MIN);
    const text = secret.repeat(300);
    const got = maskSink(text, 'brief', [secret]);
    expect(got.masked).toBe(300);
    expect(bytes(got.text) - bytes(text)).toBe(maskGrowthMax(bytes(text)));
  });

  it('holds on a longer, wide-character and overlapping value: never more than the estimate', () => {
    for (const secret of ['abcdefghij', 'жукижуки', 'aaaaaaaa']) {
      const text = `${secret}-`.repeat(120) + secret.repeat(50);
      const got = maskSink(text, 'brief', [secret]);
      expect(bytes(got.text) - bytes(text), secret).toBeLessThanOrEqual(maskGrowthMax(bytes(text)));
    }
  });
});
