import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { addWorktree } from './project-git.ts';
import { checkoutWorkersIn, traceCheckout } from './__fixtures__/checkout-trace.ts';
import { checkoutWorkers, CHECKOUT_WORKERS_ENV } from './exec/parallel-checkout.ts';

/**
 * Копия из раздела копий и группы разделения выкладывается параллельно (`checkout.workers`) —
 * по НАСТОЯЩЕМУ git: след trace2 называет процессы `git checkout--worker`. Ключ снят с запуска
 * `worktree add` — git выкладывает в один поток, процессов нет, тест красный.
 */

const FILES = 150; // выше порога git `checkout.thresholdForParallelism` (100)

let root: string;
let repo: string;

function gitIn(dir: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], {
    cwd: dir,
    encoding: 'utf8',
    windowsHide: true,
  });
}

function expectWholeTree(dir: string): void {
  expect(gitIn(dir, 'status', '--porcelain', '-uall')).toBe('');
  expect(readFileSync(join(dir, `f${FILES}.txt`), 'utf8')).toBe(`file ${FILES}\n`);
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'panel-parallel-checkout-'));
  repo = join(root, 'repo');
  execFileSync('git', ['init', '-q', '-b', 'main', repo], { windowsHide: true });
  gitIn(repo, 'config', 'core.autocrlf', 'false');
  for (let i = 1; i <= FILES; i++) writeFileSync(join(repo, `f${i}.txt`), `file ${i}\n`);
  gitIn(repo, 'add', '-A');
  gitIn(repo, 'commit', '-q', '-m', 'x');
  gitIn(repo, 'branch', 'existing');
});

afterEach(() => {
  vi.unstubAllEnvs();
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

describe('addWorktree: дерево копии выкладывается параллельно', () => {
  it('checkoutWorkers: пусто или мусор — умолчание 8, целое число берётся как есть', () => {
    expect(checkoutWorkers({})).toBe(8);
    expect(checkoutWorkers({ [CHECKOUT_WORKERS_ENV]: '0' })).toBe(0);
    expect(checkoutWorkers({ [CHECKOUT_WORKERS_ENV]: '1' })).toBe(1);
    expect(checkoutWorkers({ [CHECKOUT_WORKERS_ENV]: '8' })).toBe(8);
    expect(checkoutWorkers({ [CHECKOUT_WORKERS_ENV]: 'many' })).toBe(8);
    expect(checkoutWorkers({ [CHECKOUT_WORKERS_ENV]: '-2' })).toBe(8);
  });

  it('по умолчанию новая ветка выкладывается процессами checkout--worker, дерево целое', async () => {
    const trace = traceCheckout(root, 'default');
    const { path } = await addWorktree(repo, 'feature/default', undefined, 'main');
    expect(checkoutWorkersIn(trace)).toBeGreaterThan(0);
    expectWholeTree(path);
  });

  it('существующая ветка с двумя процессами — выкладка параллельная', async () => {
    const trace = traceCheckout(root, 'existing', '2');
    const { path } = await addWorktree(repo, 'existing');
    expect(checkoutWorkersIn(trace)).toBeGreaterThan(0);
    expectWholeTree(path);
  });

  it('копия без своей ветки (--detach) — выкладка параллельная', async () => {
    const trace = traceCheckout(root, 'detached', '2');
    const { path } = await addWorktree(repo, 'mr-head', undefined, undefined, undefined, {
      detachAt: 'main',
    });
    expect(checkoutWorkersIn(trace)).toBeGreaterThan(0);
    expectWholeTree(path);
  });

  it('выключатель 1 — прежняя выкладка в один поток: процессов нет, дерево то же', async () => {
    const trace = traceCheckout(root, 'serial', '1');
    const { path } = await addWorktree(repo, 'feature/serial');
    expect(checkoutWorkersIn(trace)).toBe(0);
    expectWholeTree(path);
  });
});
