import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { scanAnalyticsOffThread } from './scanner.ts';
import { parseMissing } from './scanner/memo-pool.ts';
import { memoNamespace } from './scanner/memo.ts';
import type { ScanOptions } from './scanner.ts';

/**
 * Настоящие потоки, ничего не подменено: запуск под флагом V8, ошибка обхода в потоке
 * и поток разбора, зависший на файле.
 */
describe('рабочие потоки аналитики', () => {
  let root: string;
  let projectsDir: string;
  let memoDir: string;
  const BASE = Date.UTC(2026, 5, 15, 12, 0, 0);

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'cc-scan-real-'));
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
  const memoFiles = (): string[] =>
    (readdirSync(memoDir, { recursive: true }) as string[]).filter((n) => n.endsWith('.json'));
  const files = (names: string[]) =>
    names.map((name) => {
      const path = join(projectsDir, `proj-${name}`, `${name}.jsonl`);
      return { path, size: statSync(path).size, mtimeMs: statSync(path).mtimeMs };
    });

  describe('сервер запущен с флагом V8', () => {
    /**
     * Дочерний процесс — как сервер с `node --max-old-space-size=… src/index.ts`: явный
     * `execArgv` потока с таким флагом Node отвергает, и до исправления каждый запрос
     * аналитики падал с `ERR_WORKER_INVALID_EXEC_ARGV`.
     */
    function underFlag(flag: string): { threadId: number; requests: number; memo: number } {
      const scanner = (name: string): string =>
        pathToFileURL(join(import.meta.dirname, 'scanner', name)).href;
      const code = `
        const { runScanInWorker } = await import(${JSON.stringify(scanner('off-thread.ts'))});
        const { parseMissing } = await import(${JSON.stringify(scanner('memo-pool.ts'))});
        const { readdirSync } = await import('node:fs');
        const input = JSON.parse(process.argv[2]);
        const scan = await runScanInWorker(input.projectsDir, input.options);
        await parseMissing(input.files, input.setup);
        const memo = readdirSync(input.setup.memoDir, { recursive: true }).filter((n) => String(n).endsWith('.json')).length;
        console.log(JSON.stringify({ threadId: scan.threadId, requests: scan.data.overall.requests, memo }));
      `;
      const input = {
        projectsDir,
        options: options(),
        files: files(['a', 'b', 'c']),
        setup: {
          memoDir,
          namespace: memoNamespace('claude', [projectsDir]),
          source: undefined,
          threads: 3,
        },
      };
      const script = join(root, 'child.mjs');
      writeFileSync(script, code);
      const run = spawnSync(
        process.execPath,
        [flag, '--experimental-strip-types', script, JSON.stringify(input)],
        { encoding: 'utf8', timeout: 60_000 },
      );
      if (run.status !== 0) throw new Error(`${run.stderr}\n${run.stdout}`);
      return JSON.parse(run.stdout.trim().split('\n').at(-1) ?? '{}');
    }

    it.each(['--max-old-space-size=512', '--stack-trace-limit=20', '--max-semi-space-size=16'])(
      'поток обхода и потоки разбора стартуют под %s',
      (flag) => {
        const result = underFlag(flag);
        // Отчёт собран в потоке (а не запасным путём в процессе), память записали потоки пула.
        expect(result.threadId).toBeGreaterThan(0);
        expect(result.requests).toBe(3);
        expect(result.memo).toBe(3);
      },
      90_000,
    );
  });

  describe('ошибка обхода в потоке', () => {
    it('обход каталога, которого нет, отклоняется с причиной, а очередь идёт дальше', async () => {
      const notADir = join(root, 'file.txt');
      writeFileSync(notADir, 'x');
      await expect(scanAnalyticsOffThread(notADir, options())).rejects.toThrow(
        /ENOTDIR|not a directory/i,
      );

      const good = await scanAnalyticsOffThread(projectsDir, options());
      expect(good.overall.requests).toBe(3);
    });
  });

  describe('поток разбора завис на файле', () => {
    let pipe: string;
    let server: Server | undefined;
    const sockets: Socket[] = [];

    beforeEach(async () => {
      // Файл, чтение которого не заканчивается: именованный канал без записи (FIFO вне Windows).
      if (process.platform === 'win32') {
        pipe = `\\\\.\\pipe\\agentdeck-hang-${process.pid}-${Date.now()}`;
        server = createServer((socket) => sockets.push(socket));
        await new Promise<void>((resolve) => server?.listen(pipe, resolve));
      } else {
        pipe = join(root, 'hang.jsonl');
        execFileSync('mkfifo', [pipe]);
      }
    });

    afterEach(async () => {
      // Зависший читатель держит соединение: без разрыва `close` не завершится.
      for (const socket of sockets) socket.destroy();
      if (server) await new Promise<void>((resolve) => server?.close(() => resolve()));
    });

    it('по таймауту поток снимается, остальные файлы разобраны, пул завершается', async () => {
      const started = Date.now();
      // Снятый поток сообщает о выходе, как только чтение оборвётся, — раньше, чем замена
      // доберёт очередь: выход старого потока не должен засчитываться за конец всего пула.
      // Отсчёт — от подключения зависшего читателя, то есть от начала таймаута разбора, а не от
      // начала теста: под нагрузкой поток запускался дольше 200 мс, разрыв приходил раньше
      // таймаута, и поток дочитывал канал до конца и клал его в память четвёртым файлом.
      let release: NodeJS.Timeout | undefined;
      server?.once('connection', () => {
        release = setTimeout(() => {
          for (const socket of sockets) socket.destroy();
        }, 1700);
      });
      await parseMissing(
        [{ path: pipe, size: 50_000_000, mtimeMs: 1 }, ...files(['a', 'b', 'c'])],
        {
          memoDir,
          namespace: memoNamespace('claude', [projectsDir]),
          source: undefined,
          // Один поток: завис он на первом файле, остальные три может разобрать только его замена.
          threads: 1,
          timeoutMs: 1500,
        },
      );
      clearTimeout(release);
      expect(Date.now() - started).toBeLessThan(20_000);
      expect(memoFiles()).toHaveLength(3);
    }, 40_000);
  });
});
