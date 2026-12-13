import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { diffFileOf } from './diff.ts';

/**
 * Круг исправлений этапа 18 (волна 2, F-03): имя файла для `unit_diff` и пакета ревьюера — буквальный
 * путь, а не шаблон. Настоящий git временного репозитория.
 */

describe('platform/git diffFileOf, fix loop w2', () => {
  it('F-03 a name like `src/[id].tsx` brings its own diff only, never the neighbours that the glob matches', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'diff-w2-'));
    try {
      const git = (...args: string[]): void => {
        const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {
          cwd: dir,
          encoding: 'utf8',
        });
        if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
      };
      const put = (file: string, body: string): void => {
        mkdirSync(dirname(join(dir, file)), { recursive: true });
        writeFileSync(join(dir, file), body);
      };
      git('init', '-q');
      for (const f of ['[id]', 'i', 'd']) put(`src/${f}.tsx`, 'export const v = 1;\n');
      git('add', '-A');
      git('commit', '-q', '-m', 'base');
      for (const f of ['[id]', 'i', 'd']) put(`src/${f}.tsx`, 'export const v = 2;\n');
      const got = await diffFileOf(dir, 'HEAD', 'src/[id].tsx');
      if (!('value' in got)) throw new Error(`diff unread: ${JSON.stringify(got)}`);
      expect(got.value.split('\n').filter((l) => l.startsWith('diff --git '))).toEqual([
        'diff --git a/src/[id].tsx b/src/[id].tsx',
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
    }
  });
});
