import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runTool } from '../run-tool.ts';
import { checkIgnored, modifiedAtSync } from './ignored.ts';

/**
 * Чтения свежести записей проверки на настоящей ФС и настоящем git (04 §свежесть записей):
 * граница `null` (бесконечность) — когда время файла не узнано, а не время каталога над ним.
 *
 * @covers platform/git/ignored.ts
 */

let root: string;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'core-ignored-'));
});
afterAll(() => {
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

describe('platform/git modifiedAtSync', () => {
  it('F-15: a path that exists but cannot be read gives null (an unbounded edge), not the folder time above it', () => {
    const repo = join(root, 'unreadable');
    mkdirSync(repo);
    writeFileSync(join(repo, 'a.ts'), 'x');
    // NUL в имени: `stat` бросает, а не отвечает «нет такого» — тот же ход, что у `EACCES` и `ELOOP`.
    expect(modifiedAtSync(repo, 'bad\0name.ts')).toBeNull();
    expect(modifiedAtSync(repo, 'a.ts')).toBe(statSync(join(repo, 'a.ts')).mtimeMs);
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'F-15: a file inside a folder with no search permission gives null',
    () => {
      const repo = join(root, 'locked-repo');
      mkdirSync(join(repo, 'locked'), { recursive: true });
      writeFileSync(join(repo, 'locked', 'gen.ts'), 'x');
      chmodSync(join(repo, 'locked'), 0o000);
      try {
        expect(modifiedAtSync(repo, 'locked/gen.ts')).toBeNull();
      } finally {
        chmodSync(join(repo, 'locked'), 0o755);
      }
    },
  );

  it('a missing file reads the nearest folder above it; a file in place of a folder is a missing path, not unreadable', () => {
    const repo = join(root, 'missing');
    mkdirSync(join(repo, 'dist'), { recursive: true });
    writeFileSync(join(repo, 'a.ts'), 'x');
    expect(modifiedAtSync(repo, 'dist/never/made.js')).toBe(statSync(join(repo, 'dist')).mtimeMs);
    expect(modifiedAtSync(repo, 'a.ts/inner.js')).toBe(statSync(join(repo, 'a.ts')).mtimeMs);
  });

  it('an absent path with no existing segment below the root answers undefined, not the root time', () => {
    const repo = join(root, 'root-only');
    mkdirSync(join(repo, 'src'), { recursive: true });
    // Время корня двигает любая правка его записей: для имени вне копии это шум (rr-l-01 `run.local`).
    expect(modifiedAtSync(repo, 'run.local')).toBeUndefined();
    expect(modifiedAtSync(repo, 'dist/gen.js')).toBeUndefined();
    expect(modifiedAtSync(repo, '')).toBeUndefined();
    // Первый сегмент есть — путь копии, и время каталога под корнем остаётся границей.
    expect(modifiedAtSync(repo, 'src/never/made.js')).toBe(statSync(join(repo, 'src')).mtimeMs);
  });

  it('"." is the copy root itself: the bound for a name the run saw that is gone now', () => {
    const repo = join(root, 'root-itself');
    mkdirSync(repo, { recursive: true });
    expect(modifiedAtSync(repo, '.')).toBe(statSync(repo).mtimeMs);
  });
});

describe('platform/git checkIgnored', () => {
  it('F-60: an answer longer than the default 1 MiB buffer is read whole, not turned into unknown', async () => {
    const repo = join(root, 'big-answer');
    mkdirSync(repo);
    const init = await runTool('git', ['-C', repo, 'init', '-q', '-b', 'main'], {
      timeoutMs: 30_000,
    });
    expect(init.ok).toBe(true);
    writeFileSync(join(repo, '.gitignore'), 'dist/\n');
    const paths = Array.from({ length: 6000 }, (_, i) => `dist/${'a'.repeat(200)}${i}.js`);
    const got = await checkIgnored(repo, paths);
    expect('value' in got ? got.value.length : got).toBe(paths.length);
  });

  it('F-67: an empty list answers without a process; exit 1 (nothing hidden) is an empty answer, not a failure', async () => {
    // Каталога нет: если бы `checkIgnored` запустил процесс, ответом было бы «не узнано».
    expect(await checkIgnored(join(root, 'no-such-dir'), [])).toEqual({ value: [] });
    const repo = join(root, 'nothing-hidden');
    mkdirSync(repo);
    expect(
      (await runTool('git', ['-C', repo, 'init', '-q', '-b', 'main'], { timeoutMs: 30_000 })).ok,
    ).toBe(true);
    writeFileSync(join(repo, '.gitignore'), 'dist/\n');
    expect(await checkIgnored(repo, ['src/a.ts', 'b.md'])).toEqual({ value: [] });
    expect(await checkIgnored(repo, ['src/a.ts', 'dist/x.js'])).toEqual({ value: ['dist/x.js'] });
  });

  it('F-61: a failure of git itself (no repository) is unknown, not an empty answer', async () => {
    const plain = join(root, 'not-a-repo');
    mkdirSync(plain);
    const got = await checkIgnored(plain, ['a.ts']);
    expect('unknown' in got ? got.unknown : got).toMatch(/check-ignore/);
  });
});
