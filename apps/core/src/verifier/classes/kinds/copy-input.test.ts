import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { copyKindInput } from './copy-input.ts';

/**
 * Вход класса вида над копией на диске: путь вне копии — в том числе через каталог-ссылку внутри
 * неё (F-04) — не читается и «не существует». Настоящие файлы и соединение каталогов.
 */

const dirs: string[] = [];
const tmp = (): string => {
  const d = mkdtempSync(join(tmpdir(), 'copy-input-'));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('copyKindInput keeps the copy boundary', () => {
  function copy(): { root: string; outside: string } {
    const root = tmp();
    const outside = tmp();
    mkdirSync(join(root, 'docs'));
    writeFileSync(join(root, 'docs/a.md'), '\uFEFFinside');
    writeFileSync(join(outside, 'secret.json'), '{"token": SECRETVALUE_123}');
    symlinkSync(outside, join(root, 'docs/link'), 'junction');
    return { root, outside };
  }

  it('a directory link inside the copy to a folder outside: nothing is read, listed or found (F-04)', () => {
    const { root } = copy();
    const input = copyKindInput(root, ['docs/link/secret.json']);
    expect(input.read('docs/link/secret.json')).toBeNull();
    expect(input.exists('docs/link/secret.json')).toBe(false);
    expect(input.exists('docs/link/nothing.json')).toBe(false);
    expect(input.list('docs/link')).toBeNull();
  });

  it('a path inside the copy is read without the byte order mark, listed and found', () => {
    const { root } = copy();
    const input = copyKindInput(root, ['docs/a.md']);
    expect(input.read('docs/a.md')).toBe('inside');
    expect(input.exists('docs/a.md')).toBe(true);
    expect(input.exists('docs/new.md')).toBe(false);
    expect(input.list('docs')).toContain('a.md');
    expect(input.list('.')).toContain('docs');
  });

  it('a lexical escape, an absolute path and a NUL are refused', () => {
    const { root, outside } = copy();
    const input = copyKindInput(root, []);
    expect(input.read('../x')).toBeNull();
    expect(input.exists(join(outside, 'secret.json'))).toBe(false);
    expect(input.read(join(outside, 'secret.json'))).toBeNull();
    expect(input.list('..')).toBeNull();
    expect(input.exists('docs/a.md\0')).toBe(false);
  });
});
