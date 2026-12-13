import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { tempDir } from '../../journal/__fixtures__/journal-harness.ts';
import { discardHandOffDraft } from './delegation-draft.ts';

/**
 * F-153: отказ удалить один добавленный файл (занят другим процессом на Windows) не оставляет в
 * копии остальные добавленные файлы: все пути пройдены, потом отказ с именами. Занятость файла
 * подменяется на границе — удалением, которое отказывает одному пути.
 */

vi.mock('../../platform/draft-files.ts', async (original) => {
  const real = await original<typeof import('../../platform/draft-files.ts')>();
  return {
    ...real,
    removeDraftFile: (dir: string, path: string): void => {
      if (path === 'src/busy.ts') throw new Error(`draft file ${path} not removed: EBUSY`);
      real.removeDraftFile(dir, path);
    },
  };
});

const git = (dir: string, ...args: string[]): string =>
  execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' }).trim();

describe('F-153: a file that cannot be removed does not keep the other added files', () => {
  it('busy.ts refuses, later.ts is still removed, and the refusal names busy.ts', async () => {
    const dir = tempDir('draft-removal-');
    mkdirSync(join(dir, 'src'), { recursive: true });
    writeFileSync(join(dir, 'src/keep.ts'), 'k\n');
    git(dir, 'init', '-q', '-b', 'main');
    git(dir, 'add', '-A');
    git(dir, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '-m', 'base');
    const ref = git(dir, 'rev-parse', 'HEAD');
    for (const f of ['busy.ts', 'later.ts']) {
      mkdirSync(dirname(join(dir, 'src', f)), { recursive: true });
      writeFileSync(join(dir, 'src', f), 'new\n');
    }
    await expect(
      discardHandOffDraft(dir, ref, { paths: ['src/**'], unitOwned: ['src/**'] }),
    ).rejects.toThrow(/src\/busy\.ts not removed/);
    expect(existsSync(join(dir, 'src/later.ts'))).toBe(false);
  });
});
