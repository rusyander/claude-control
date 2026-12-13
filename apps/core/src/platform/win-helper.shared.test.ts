import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { CORE_HOME_ENV } from './core-home.ts';
import { helperDllPath, runWinHelper } from './win-helper.ts';

/**
 * `spawnHelper` зовёт настоящие `helperDllPath()` и `ensureCacheDir()` (создаёт каталог кэша) до
 * подменённого запуска: дом ядра здесь свой одноразовый, а не дом пользователя (F-328).
 */
const home = mkdtempSync(join(tmpdir(), 'win-helper-shared-'));
beforeAll(() => {
  vi.stubEnv(CORE_HOME_ENV, home);
});
afterAll(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

/**
 * Помощник PowerShell ядра: чтения без плана (`tcp` — пир каждой команды, `table` — потомки
 * сессии) делят один запуск на очередь вопросов; `kill` и `environ` не делятся никогда. Запуск
 * процесса подменён — граница ОС; выбор, что делится, и очередь — настоящие.
 */

const runs = vi.hoisted(() => [] as string[]);

vi.mock('./run-tool.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./run-tool.ts')>();
  return {
    ...actual,
    runTool: (_exe: string, _args: string[], options: { env?: Record<string, string> }) => {
      const op = options.env?.AGENTDECK_CORE_HELPER_OP ?? '?';
      runs.push(`${op}:${options.env?.AGENTDECK_CORE_HELPER_PLAN ?? ''}`);
      return new Promise((done) =>
        setTimeout(
          () =>
            done({
              ok: true,
              code: 0,
              stdout: `${op}#${runs.length}`,
              stderr: '',
              timedOut: false,
            }),
          30,
        ),
      );
    },
  };
});

afterEach(() => {
  runs.length = 0;
});

describe('runWinHelper — чтения без плана делятся, команды — нет', () => {
  it('пять вопросов `tcp` разом — два запуска; очередь получает чтение, начатое после неё', async () => {
    const got = await Promise.all([1, 2, 3, 4, 5].map(() => runWinHelper('tcp')));
    expect(runs).toEqual(['tcp:', 'tcp:']);
    expect(got.map((r) => (r.ok ? r.stdout : '')).sort()).toEqual([
      'tcp#1',
      'tcp#2',
      'tcp#2',
      'tcp#2',
      'tcp#2',
    ]);
  });

  it('каталог кэша помощника создаётся только в доме теста, не в доме пользователя (F-328)', async () => {
    const dll = helperDllPath();
    expect(resolve(dll).startsWith(resolve(home))).toBe(true);
    await runWinHelper('kill', '1 2');
    expect(existsSync(join(home, 'cache'))).toBe(true);
  });

  it('`tcp` и `table` — разные очереди', async () => {
    await Promise.all([runWinHelper('tcp'), runWinHelper('table')]);
    expect(runs.sort()).toEqual(['table:', 'tcp:']);
  });

  it('`kill` с планом и `environ` запускаются каждый раз', async () => {
    await Promise.all([
      runWinHelper('kill', '1 2'),
      runWinHelper('kill', '1 2'),
      runWinHelper('environ', 'A=B'),
      runWinHelper('environ', 'A=B'),
    ]);
    expect(runs).toHaveLength(4);
  });
});
