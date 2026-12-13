import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { baseViewOf } from './kinds.ts';
import { BASE_MARKDOWN_MAX } from './kinds/base-view.ts';

/**
 * Запасной путь основы (F-87): `git grep` не прошёл (вывод больше предела, таймаут) — тексты читаются
 * по файлу на вызов: изменённые и остальные, сколько влезает в `BASE_MARKDOWN_MAX`. Подменён только
 * `git grep`, остальные вызовы git настоящие.
 */

const control = vi.hoisted(() => ({ grepFails: false, greps: 0 }));

vi.mock('../../platform/git/run.ts', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../platform/git/run.ts')>();
  return {
    ...real,
    git: (...args: Parameters<typeof real.git>) => {
      if (args[1][0] === 'grep') {
        control.greps += 1;
        if (control.grepFails) return Promise.resolve({ code: 2, stdout: '' });
      }
      return real.git(...args);
    },
  };
});

const made: string[] = [];
afterAll(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});

function repo(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'kinds-fallback-'));
  made.push(dir);
  const git = (...args: string[]) =>
    spawnSync(
      'git',
      ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'core.autocrlf=false', ...args],
      { cwd: dir },
    );
  expect(git('init', '-q').status).toBe(0);
  for (const [file, body] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), body);
  }
  expect(git('add', '-A').status).toBe(0);
  expect(git('commit', '-q', '-m', 'base').status).toBe(0);
  return dir;
}

describe('baseViewOf when git grep fails (F-87)', () => {
  const files: Record<string, string> = {
    'docs/guide.md': '# Guide\n\n## Part\n',
    'docs/other.md': '# Other\n',
    'zz/last.md': '# Last\n',
  };
  for (let i = 0; i < BASE_MARKDOWN_MAX + 5; i++)
    files[`notes/n${String(i).padStart(3, '0')}.md`] = `# N${i}\n`;
  let dir = '';
  beforeAll(() => {
    dir = repo(files);
  }, 120_000);
  const last = `notes/n${String(BASE_MARKDOWN_MAX + 4).padStart(3, '0')}.md`;

  it('reads the changed file and the files that fit the limit one by one; the rest has no text', async () => {
    control.grepFails = true;
    control.greps = 0;
    try {
      const base = await baseViewOf(dir, 'HEAD', ['zz/last.md']);
      expect(control.greps).toBe(1);
      // Изменённый файл идёт первым, хоть он последний по порядку.
      expect(base?.read('zz/last.md')).toBe('# Last\n');
      expect(base?.read('docs/guide.md')).toBe('# Guide\n\n## Part\n');
      expect(base?.read('notes/n000.md')).toBe('# N0\n');
      // Файл за пределом выборки читается как «нет текста», а не как пустой; существует он по-прежнему.
      expect(base?.read(last)).toBeNull();
      expect(base?.exists(last)).toBe(true);
    } finally {
      control.grepFails = false;
    }
  }, 120_000);

  it('the same revision with a working git grep reads every file', async () => {
    const base = await baseViewOf(dir, 'HEAD', ['zz/last.md']);
    expect(base?.read(last)).toBe(`# N${BASE_MARKDOWN_MAX + 4}\n`);
    expect(base?.read('zz/last.md')).toBe('# Last\n');
  }, 120_000);
});
