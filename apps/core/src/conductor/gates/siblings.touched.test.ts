import { describe, expect, it } from 'vitest';
import { touchedOwnedOf } from './siblings.ts';

/**
 * Что единица, владеющая путями, теряет под чужой правкой (G1, ts-l-03): изменённые файлы,
 * попавшие в её пути — маска, точный путь; остальное и пустое владение — ничего.
 *
 * @covers conductor/gates/siblings.ts
 */
describe('touchedOwnedOf', () => {
  const changed = [
    'packages/core-lib/src/errors.ts',
    'packages/core-lib/test/ledger.test.ts',
    'packages/api/src/store.ts',
  ];

  it('a glob owned path matches every changed file under it, in the changed order', () => {
    expect(touchedOwnedOf(changed, ['packages/core-lib/**'])).toEqual([
      'packages/core-lib/src/errors.ts',
      'packages/core-lib/test/ledger.test.ts',
    ]);
  });

  it('an exact owned path matches only that file', () => {
    expect(touchedOwnedOf(changed, ['packages/api/src/store.ts'])).toEqual([
      'packages/api/src/store.ts',
    ]);
  });

  it('a file outside every owned path is not touched; no owned paths or no changes touch nothing', () => {
    expect(touchedOwnedOf(changed, ['packages/cli/**'])).toEqual([]);
    expect(touchedOwnedOf(changed, [])).toEqual([]);
    expect(touchedOwnedOf([], ['packages/**'])).toEqual([]);
  });

  it('a sibling path with the same prefix but another directory is not a match', () => {
    expect(touchedOwnedOf(['packages/core-lib-extra/a.ts'], ['packages/core-lib/**'])).toEqual([]);
  });
});
