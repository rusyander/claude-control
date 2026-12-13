import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ToolOptions } from '../run-tool.ts';
import { git, GitFailure } from './run.ts';

/**
 * Предел вывода вызова git (`maxBuffer`): большой вывод — сбой вызова, а не обрезанный ответ;
 * без предела вызов идёт с пределом по умолчанию у `runTool`.
 *
 * @covers platform/git/run.ts
 */

let dir: string;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'core-git-run-'));
});
afterAll(() => {
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

describe('platform/git git() maxBuffer', () => {
  it('passes the named limit to the tool run, and names none when the caller gave none', async () => {
    const seen: ToolOptions[] = [];
    const run = async (_file: string, _args: readonly string[], options?: ToolOptions) => {
      seen.push(options ?? {});
      return { ok: true as const, code: 0, stdout: '', stderr: '', timedOut: false as const };
    };
    await git(dir, ['status'], { timeoutMs: 1000, run, maxBuffer: 1234 });
    await git(dir, ['status'], { timeoutMs: 1000, run });
    expect(seen[0]?.maxBuffer).toBe(1234);
    expect(seen[1]).not.toHaveProperty('maxBuffer');
  });

  it('on real git an output past the limit is a call failure, not a cut answer', async () => {
    const whole = await git(dir, ['--version'], { timeoutMs: 20_000 });
    expect(whole.stdout).toMatch(/^git version /);
    await expect(
      git(dir, ['--version'], { timeoutMs: 20_000, maxBuffer: 4 }),
    ).rejects.toBeInstanceOf(GitFailure);
  });
});
