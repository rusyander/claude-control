import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { tempDir } from '../../journal/__fixtures__/journal-harness.ts';
import { fileSize } from './files.ts';

/**
 * F-125: размер файла не идёт по ссылке — ссылка (соединение, петля) отвечает «неизвестно» и не
 * бросает, чтобы чужая ссылка в копии не отказывала шаг.
 */

describe('fileSize', () => {
  it('a file has its size, a missing path is absent', () => {
    const dir = tempDir('file-size-');
    writeFileSync(join(dir, 'a.txt'), 'abcd');
    expect(fileSize(join(dir, 'a.txt'))).toEqual({ value: 4 });
    expect(fileSize(join(dir, 'none.txt'))).toEqual({ absent: true });
  });

  it('a link (junction to a folder, here) is unknown with its name, never a throw', () => {
    const dir = tempDir('file-size-link-');
    const target = join(dir, 'target');
    mkdirSync(target);
    writeFileSync(join(target, 'f.txt'), 'x');
    symlinkSync(target, join(dir, 'lnk'), 'junction');
    const got = fileSize(join(dir, 'lnk'));
    expect(got).toMatchObject({ unknown: expect.stringContaining('lnk') });
  });

  it('a link loop is unknown, never ELOOP (a file symlink needs a privilege on Windows: skipped there)', () => {
    const dir = tempDir('file-size-loop-');
    try {
      symlinkSync('loop', join(dir, 'loop'));
    } catch {
      return;
    }
    expect(() => fileSize(join(dir, 'loop'))).not.toThrow();
    expect(fileSize(join(dir, 'loop'))).toMatchObject({ unknown: expect.any(String) });
  });
});
