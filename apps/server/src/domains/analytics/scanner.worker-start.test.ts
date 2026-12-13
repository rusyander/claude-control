import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { scanAnalytics, scanAnalyticsOffThread } from './scanner.ts';
import { runScanInWorker, WorkerStartError } from './scanner/off-thread.ts';
import { parseMissing } from './scanner/memo-pool.ts';
import { memoNamespace } from './scanner/memo.ts';
import type { ScanOptions } from './scanner.ts';

/**
 * Аргументы рабочего потока подменены списком, который Node отвергает
 * (`ERR_WORKER_INVALID_EXEC_ARGV`: флаги V8 в явном `execArgv` потока недопустимы).
 * Сам `Worker` настоящий: подменено лишь то, что ему передаётся, — так поток
 * действительно не запускается, как на сервере с `--max-old-space-size`, а проверка
 * видит, что обход при этом не падает.
 */
vi.mock('./scanner/worker-args.ts', () => ({
  execArgvForWorker: () => ['--max-old-space-size=512'],
}));

describe('поток обхода, который не запустился', () => {
  let root: string;
  let projectsDir: string;
  let memoDir: string;
  const BASE = Date.UTC(2026, 5, 15, 12, 0, 0);

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'cc-scan-start-'));
    projectsDir = join(root, 'projects');
    memoDir = join(root, 'memo');
    mkdirSync(projectsDir, { recursive: true });
    for (const name of ['a', 'b', 'c']) {
      mkdirSync(join(projectsDir, `proj-${name}`), { recursive: true });
      const entry = {
        type: 'assistant',
        timestamp: new Date(BASE + 1000).toISOString(),
        sessionId: name,
        cwd: `/work/${name}`,
        requestId: `req_${name}`,
        message: {
          id: `msg_${name}`,
          model: 'claude-opus-4-8',
          content: [],
          usage: { input_tokens: 100, output_tokens: 10 },
        },
      };
      writeFileSync(
        join(projectsDir, `proj-${name}`, `${name}.jsonl`),
        JSON.stringify(entry) + '\n',
      );
    }
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  const options = (extra: Partial<ScanOptions> = {}): ScanOptions => ({
    days: 30,
    since: BASE - 3600_000,
    until: BASE + 3600_000,
    recentSessionsLimit: 25,
    ...extra,
  });
  const same = <T extends { scanDurationMs: number }>(value: T): Omit<T, 'scanDurationMs'> => {
    const { scanDurationMs: _ignored, ...rest } = value;
    return rest;
  };
  const memoFiles = (): string[] =>
    (readdirSync(memoDir, { recursive: true }) as string[]).filter((n) => n.endsWith('.json'));

  it('поток не запускается — это отказ запуска, а не обхода', async () => {
    await expect(runScanInWorker(projectsDir, options())).rejects.toBeInstanceOf(WorkerStartError);
  });

  it('обход идёт в процессе и даёт тот же отчёт, а не падает', async () => {
    const inProcess = await scanAnalytics(projectsDir, options());
    const report = await scanAnalyticsOffThread(projectsDir, options());
    expect(report.overall.requests).toBe(3);
    expect(same(report)).toEqual(same(inProcess));
  });

  it('после отказа запуска следующие обходы не стоят в очереди', async () => {
    await scanAnalyticsOffThread(projectsDir, options());
    const again = await scanAnalyticsOffThread(projectsDir, options());
    expect(again.overall.requests).toBe(3);
  });

  it('пул разбора не запустился — обход не падает, память пишет последовательный проход', async () => {
    const serial = await scanAnalytics(projectsDir, options());
    const report = await scanAnalytics(
      projectsDir,
      options({ memoDir, parseThreads: 3, parseMinBytes: 1 }),
    );
    expect(same(report)).toEqual(same(serial));
    expect(memoFiles()).toHaveLength(3);
  });

  it('parseMissing при отказе запуска завершается сразу и ничего не пишет', async () => {
    const files = ['a', 'b', 'c'].map((name) => ({
      path: join(projectsDir, `proj-${name}`, `${name}.jsonl`),
      size: 100,
      mtimeMs: 1,
    }));
    await parseMissing(files, {
      memoDir,
      namespace: memoNamespace('claude', [projectsDir]),
      source: undefined,
      threads: 3,
    });
    expect(() => readdirSync(memoDir)).toThrow();
  });
});
