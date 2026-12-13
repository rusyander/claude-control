import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { addBranchWorktree } from '../copy-git.ts';
import { CHECKOUT_WORKERS_ENV, checkoutWorkers } from './parallel-checkout.ts';
import { addDetachedWorktree } from './worktree.ts';

/**
 * Параллельная выкладка копии (`checkout.workers`) — по НАСТОЯЩЕМУ git: след trace2 называет
 * каждый запущенный процесс `git checkout--worker`. Убрать ключ с любой из трёх выкладок
 * (отделённая копия, новая ветка, существующая ветка) — git выкладывает в один поток, процессов
 * нет, тест красный. Глобальный и системный конфиг git отрезаны: решает только наш ключ.
 */

const FILES = 150; // выше порога git `checkout.thresholdForParallelism` (100)

let root: string;
let repo: string;
let emptyConfig: string;
let seq = 0;

function git(...args: string[]): string {
  return execFileSync('git', ['-C', repo, ...args], {
    encoding: 'utf8',
    env: isolatedEnv(),
  });
}

function isolatedEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    ...process.env,
    GIT_CONFIG_GLOBAL: emptyConfig,
    GIT_CONFIG_NOSYSTEM: '1',
    ...extra,
  };
}

/** Число запусков `git checkout--worker` в следе trace2 одной выкладки. */
function workersIn(trace: string): number {
  return readFileSync(trace, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { event?: string; argv?: string[] })
    .filter((row) => row.event === 'child_start' && row.argv?.includes('checkout--worker')).length;
}

/** Окружение выкладки со следом trace2; без `workers` — умолчание, даже если у процесса задан выключатель. */
function traced(workers = ''): { trace: string; env: NodeJS.ProcessEnv } {
  const trace = join(root, `trace-${++seq}.json`);
  return {
    trace,
    env: isolatedEnv({ GIT_TRACE2_EVENT: trace, [CHECKOUT_WORKERS_ENV]: workers }),
  };
}

function expectWholeTree(dir: string): void {
  const status = execFileSync('git', ['-C', dir, 'status', '--porcelain', '-uall'], {
    encoding: 'utf8',
    env: isolatedEnv(),
  });
  expect(status).toBe('');
  expect(readFileSync(join(dir, `f${FILES}.txt`), 'utf8')).toBe(`file ${FILES}\n`);
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'core-parallel-checkout-'));
  emptyConfig = join(root, 'empty.gitconfig');
  writeFileSync(emptyConfig, '');
  repo = join(root, 'repo');
  execFileSync('git', ['init', '-q', '-b', 'main', repo], { env: isolatedEnv() });
  git('config', 'core.autocrlf', 'false');
  for (let i = 1; i <= FILES; i++) writeFileSync(join(repo, `f${i}.txt`), `file ${i}\n`);
  git('add', '-A');
  git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '-m', 'x');
  git('branch', 'existing');
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

describe('platform/git parallel checkout of a copy', () => {
  it('checkoutWorkers: unset or garbage is the default 8, a whole number is taken as is', () => {
    expect(checkoutWorkers({})).toBe(8);
    expect(checkoutWorkers({ [CHECKOUT_WORKERS_ENV]: ' ' })).toBe(8);
    expect(checkoutWorkers({ [CHECKOUT_WORKERS_ENV]: '0' })).toBe(0);
    expect(checkoutWorkers({ [CHECKOUT_WORKERS_ENV]: '1' })).toBe(1);
    expect(checkoutWorkers({ [CHECKOUT_WORKERS_ENV]: '4' })).toBe(4);
    expect(checkoutWorkers({ [CHECKOUT_WORKERS_ENV]: 'many' })).toBe(8);
    expect(checkoutWorkers({ [CHECKOUT_WORKERS_ENV]: '-2' })).toBe(8);
    expect(checkoutWorkers({ [CHECKOUT_WORKERS_ENV]: '2.5' })).toBe(8);
  });

  it('by default a detached copy is checked out by worker processes and comes out whole', async () => {
    const { trace, env } = traced();
    const dir = join(root, 'detached-default');
    const added = await addDetachedWorktree(repo, dir, 'main', { env });
    expect(added).toHaveProperty('created', dir);
    expect(workersIn(trace)).toBeGreaterThan(0);
    expectWholeTree(dir);
  });

  it('a detached copy with 2 workers asked runs checkout workers', async () => {
    const { trace, env } = traced('2');
    const dir = join(root, 'detached-2');
    expect(await addDetachedWorktree(repo, dir, 'main', { env })).toHaveProperty('created', dir);
    expect(workersIn(trace)).toBeGreaterThan(0);
    expectWholeTree(dir);
  });

  it('a copy on a new branch runs checkout workers', async () => {
    const { trace, env } = traced('2');
    const dir = join(root, 'branch-new');
    const added = await addBranchWorktree(repo, dir, 'task-new', 'main', { env });
    expect(added).toHaveProperty('created', dir);
    expect(workersIn(trace)).toBeGreaterThan(0);
    expectWholeTree(dir);
  });

  it('a copy on an existing branch runs checkout workers', async () => {
    const { trace, env } = traced('2');
    const dir = join(root, 'branch-existing');
    const added = await addBranchWorktree(repo, dir, 'existing', 'main', { env });
    expect(added).toHaveProperty('created', dir);
    expect(workersIn(trace)).toBeGreaterThan(0);
    expectWholeTree(dir);
  });

  it('the switch at 1 is the old serial checkout: no worker process, the same whole tree', async () => {
    const { trace, env } = traced('1');
    const dir = join(root, 'serial');
    expect(await addDetachedWorktree(repo, dir, 'main', { env })).toHaveProperty('created', dir);
    expect(workersIn(trace)).toBe(0);
    expectWholeTree(dir);
  });
});
