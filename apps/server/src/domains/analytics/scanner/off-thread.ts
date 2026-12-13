import { Worker } from 'node:worker_threads';
import type { Analytics } from '@agentdeck/contracts';
import { coded } from '../../../lib/server-text/server-text.ts';
import { scanAnalytics } from './scan.ts';
import type { ScanOptions } from './types.ts';
import { execArgvForWorker } from './worker-args.ts';

/**
 * Обход транскриптов в рабочем потоке. Сервер панели — один поток на все
 * запросы, и обход в нём (секунды на сутки, минуты на месяц) отнимал у остальной
 * панели процессор и время потока.
 *
 * Рабочий поток грузит те же `.ts` тем же способом, что сервер (см. `worker-args.ts`).
 * Поток, который не удалось запустить, — не отказ аналитики: обход идёт в процессе,
 * как до появления потока.
 */

export type ScanReport = Omit<Analytics, 'runningAgents' | 'topSkills'>;

type WorkerMessage =
  | { ok: true; data: ScanReport; threadId: number }
  | { ok: false; message: string; stack?: string };

/** Поток не стартовал (отвергнуты аргументы, нет ресурсов); сам обход ещё не начинался. */
export class WorkerStartError extends Error {
  constructor(cause: unknown) {
    super(`Поток обхода аналитики не запустился: ${String(cause)}`, { cause });
  }
}

/** Обходы идут по одному: второй обход, начатый вместе с первым, читал бы те же файлы заново. */
let queue: Promise<unknown> = Promise.resolve();

/** Один обход в своём потоке; вместе с отчётом — номер потока, в котором он шёл. */
export function runScanInWorker(
  projectsDir: string,
  options: ScanOptions,
): Promise<{ data: ScanReport; threadId: number }> {
  return new Promise((resolve, reject) => {
    let worker: Worker;
    try {
      worker = new Worker(new URL('./scan-worker.ts', import.meta.url), {
        workerData: { projectsDir, options },
        execArgv: execArgvForWorker(),
      });
    } catch (error) {
      reject(new WorkerStartError(error));
      return;
    }
    let settled = false;
    worker.once('message', (message: WorkerMessage) => {
      settled = true;
      if (message.ok) resolve({ data: message.data, threadId: message.threadId });
      else reject(Object.assign(new Error(message.message), { stack: message.stack }));
    });
    worker.once('error', (error) => {
      settled = true;
      reject(error);
    });
    worker.once('exit', (code) => {
      // Уходит ответом маршрута аналитики — с кодом, чтобы английская панель не показала его по-русски.
      if (!settled)
        reject(
          coded(
            new Error(`Поток обхода аналитики завершился с кодом ${code}`),
            'analytics-scan-worker-exit',
            {
              code: String(code),
            },
          ),
        );
    });
  });
}

export function scanAnalyticsOffThread(
  projectsDir: string,
  options: ScanOptions,
): Promise<ScanReport> {
  const run = queue.then(() =>
    runScanInWorker(projectsDir, options).then(
      (result) => result.data,
      (error: unknown) => {
        if (error instanceof WorkerStartError) return scanAnalytics(projectsDir, options);
        throw error;
      },
    ),
  );
  queue = run.catch(() => undefined);
  return run;
}
