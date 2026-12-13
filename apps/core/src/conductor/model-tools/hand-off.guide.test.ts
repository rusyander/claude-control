import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { TaskFoldState } from '../../journal/reduce/reduce.types.ts';
import { pathsOutside } from './hand-off.ts';

const GUIDE = new URL('../../../../../docs/diagrams/core-guide/generate.mjs', import.meta.url);

/** Текст карточки `x:handoff` генератора схемы: от её вызова до следующей карточки. */
function handOffCard(): string {
  const src = readFileSync(GUIDE, 'utf8');
  const start = src.indexOf("'x:handoff'");
  const end = src.indexOf('card(', start);
  return src.slice(start, end);
}

/**
 * Схема «Лестница делегирования» описывает вход hand_off для человека. Пока ядро отвергает маску в
 * пути, карточка не обещает «глобы» (F-17: схема обещала «пути или глобы», вызов с маской — отказ).
 */
describe('схема hand_off не обещает вход, который ядро отвергает', () => {
  it('маска в пути — отказ, и карточка схемы глобов не называет', () => {
    const solo = { units: { u1: { ownedPaths: [] } } } as unknown as TaskFoldState;
    expect(pathsOutside(solo, 'u1', ['src/*.ts'])).toEqual(['src/*.ts']);
    const card = handOffCard();
    expect(card).toContain('путей своей единицы');
    expect(card).not.toMatch(/глоб/i);
  });
});
