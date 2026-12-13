import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MUTATE_USAGE, runMutateCommand } from './cli.ts';

/**
 * Отказы командной строки `mutate`: каждый разбор называет, чего не хватило, и печатает справку;
 * тексты отказов читает агент, поэтому закреплены словами, а не только кодом выхода 2.
 *
 * @covers verifier/mutate/cli.ts
 */

let dir: string;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'core-mutate-cli-'));
});
afterAll(() => {
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

async function refused(argv: string[]): Promise<{ code: number; lines: string[] }> {
  const lines: string[] = [];
  const io = { out: (l: string) => lines.push(l), err: (l: string) => lines.push(l) };
  const code = await runMutateCommand(argv, io, { cwd: dir });
  return { code, lines };
}

describe('verifier/mutate command line refusals', () => {
  it.each([
    [[], 'mutate: no plan file'],
    [['--root'], 'mutate: --root needs a directory'],
    [['plan.json', '--wait'], 'mutate: --wait needs a number of seconds'],
    [['plan.json', '--wait', '-1'], 'mutate: --wait needs a number of seconds'],
    // F-355: пустое значение не «ноль секунд», а флаг вместо каталога не каталог.
    [['plan.json', '--wait', ''], 'mutate: --wait needs a number of seconds'],
    [['plan.json', '--wait', '  '], 'mutate: --wait needs a number of seconds'],
    [['--root', '--wait', '5', 'plan.json'], 'mutate: --root needs a directory'],
    [['plan.json', '--frob'], 'mutate: unknown flag --frob'],
    [['a.json', 'b.json'], 'mutate: unexpected argument b.json'],
  ])('%j is refused with exit 2: "%s", then the usage', async (argv, message) => {
    const got = await refused(argv);
    expect(got.code).toBe(2);
    expect(got.lines).toEqual([message, MUTATE_USAGE]);
  });

  it('a plan file that does not exist is refused with exit 2, naming the plan and why it is unreadable', async () => {
    const got = await refused(['gone.json']);
    expect(got.code).toBe(2);
    expect(got.lines).toEqual([
      `mutate: plan ${join(dir, 'gone.json')} is unreadable: no such file`,
    ]);
  });
});
