import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { afterEach, describe, expect, it } from 'vitest';

import {
  filesNeedingIsolation,
  sharedModulesAllowed,
} from '../../../../tools/vitest-isolation.mjs';

/**
 * Какие файлы теста пакет гонит С изоляцией модулей (tools/vitest-isolation.mjs). Файл с
 * `vi.mock`, попавший в общий поток, подменил бы модуль соседям; пропущенный в изолированный
 * проект путь (не тот вид пути) молча отправил бы весь набор не туда.
 */
const roots: string[] = [];
afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tree(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'vt-isolation-'));
  roots.push(root);
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(join(root, rel, '..'), { recursive: true });
    writeFileSync(join(root, rel), text);
  }
  return root;
}

describe('files needing module isolation (tools/vitest-isolation.mjs)', () => {
  it('every registry call is found, in any spacing; plain spies, stubs and non-test files are not', () => {
    const root = tree({
      'src/a/mock.test.ts': "vi.mock('./dep', () => ({}));",
      'src/a/do-mock.test.tsx': "await vi.doMock('../x');",
      'src/b/unmock.test.ts': "vi.unmock('y');",
      'src/b/do-unmock.test.mjs': "vi.doUnmock('y');",
      'src/c/reset.test.ts': 'beforeEach(() => vi.resetModules());',
      'src/c/spaced.test.ts': "vi . mock ('z');",
      'src/d/spy.test.ts': "vi.spyOn(obj, 'm'); vi.stubGlobal('fetch', f); vi.fn();",
      'src/d/hoisted.test.ts': 'const h = vi.hoisted(() => 1);',
      'src/d/mock-in-helper.ts': "vi.mock('./dep');",
      'src/d/mocked-name.test.ts': "const vimock = 1; it('vi.mocked(x)', () => {});",
    });
    expect(filesNeedingIsolation(root)).toEqual([
      'src/a/do-mock.test.tsx',
      'src/a/mock.test.ts',
      'src/b/do-unmock.test.mjs',
      'src/b/unmock.test.ts',
      'src/c/reset.test.ts',
      'src/c/spaced.test.ts',
    ]);
  });

  it('paths are relative to the package with forward slashes, whatever form the root comes in', () => {
    const root = tree({ 'src/x/y.test.ts': "vi.mock('a');" });
    // vitest.config.ts берёт корень из `new URL('.', import.meta.url)` — с косой чертой в конце.
    const withSlash = join(root, '/');
    const fromUrl = new URL('.', pathToFileURL(join(root, 'vitest.config.ts')));
    for (const form of [
      root,
      withSlash,
      decodeURIComponent(fromUrl.pathname).replace(/^\/(\w:)/, '$1'),
    ])
      expect(filesNeedingIsolation(form)).toEqual(['src/x/y.test.ts']);
  });

  it('only AGENTDECK_VITEST_ISOLATE=1 turns shared modules off', () => {
    expect(sharedModulesAllowed({})).toBe(true);
    expect(sharedModulesAllowed({ AGENTDECK_VITEST_ISOLATE: '0' })).toBe(true);
    expect(sharedModulesAllowed({ AGENTDECK_VITEST_ISOLATE: '1' })).toBe(false);
  });
});
