import { describe, expect, it } from 'vitest';
import { newId } from '../../lib/ids/uuidv7.ts';
import { baseTreeName } from './base-tree.ts';

/**
 * Имя каталога дерева базы короткое: pnpm 12 на Windows не пишет состояние задач по пути длиннее
 * 259 знаков (без `\\?\`), а к корню дерева он добавляет ~122 знака. Полный uuid в имени съедал 24
 * из оставшихся — стенд теста `wiring.unnamed-rerun` выходил на 261 знак и база краснела до теста.
 */

describe('baseTreeName: the base tree dir keeps the pnpm 12 task-state path short', () => {
  it('takes the random tail of the id, never the whole uuid', () => {
    expect(baseTreeName('01a24cc8-09b4-7000-a2be-aa718bc6b345')).toBe('base-aa718bc6b345');
    const name = baseTreeName(newId());
    expect(name).toMatch(/^base-[0-9a-f]{12}$/);
  });

  it('two trees started in the same millisecond get different names (the tail is random, not time)', () => {
    const names = new Set(Array.from({ length: 200 }, () => baseTreeName(newId())));
    expect(names.size).toBe(200);
  });
});
