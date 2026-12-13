import { Worker } from 'node:worker_threads';
import type { TranscriptFile } from './memo.ts';
import type { ForeignSource } from './types.ts';
import { execArgvForWorker } from './worker-args.ts';

/**
 * Параллельный разбор файлов, которых ещё нет в памяти. Разбор — процессор
 * (`JSON.parse` ~10 мс на мегабайт), а холодный обход месяца — это 17 ГБ: в одном
 * потоке минуты при простаивающих ядрах. Потоки заполняют память, а отчёт после
 * них собирается обычным последовательным проходом по ней, так что порядок учёта,
 * а с ним и каждое число отчёта, от числа потоков не зависит.
 *
 * Пул ничего не обязан довести до конца: поток, который не запустился, упал или
 * завис на файле, оставляет файл без памяти, и последовательный проход разберёт его
 * сам. Поэтому ни одна из этих бед не роняет обход и не держит очередь обходов.
 */

/** Меньше этого разбирать потоками не стоит: запуск потока — десятки миллисекунд. */
export const POOL_MIN_BYTES = 32 * 1024 * 1024;

/** Дольше этого один файл не разбирается: разбор самого большого (~500 МБ) идёт секунды. */
export const PARSE_TIMEOUT_MS = 120_000;

export async function parseMissing(
  files: TranscriptFile[],
  setup: {
    memoDir: string;
    namespace: string;
    source: ForeignSource | undefined;
    threads: number;
    timeoutMs?: number;
  },
): Promise<void> {
  // Крупные первыми: хвост из одного огромного файла не растягивает прогон.
  const queue = [...files].sort((a, b) => b.size - a.size);
  const count = Math.min(setup.threads, queue.length);
  const timeoutMs = setup.timeoutMs ?? PARSE_TIMEOUT_MS;
  const workerData = {
    memoDir: setup.memoDir,
    namespace: setup.namespace,
    source: setup.source,
  };

  /** Одно место в пуле: поток живёт, пока в очереди есть файлы; завис — заменяется новым. */
  const slot = (): Promise<void> =>
    new Promise<void>((resolve) => {
      let worker: Worker;
      try {
        worker = new Worker(new URL('./memo-worker.ts', import.meta.url), {
          workerData,
          execArgv: execArgvForWorker(),
        });
      } catch {
        // поток не запустился: файлы разберёт последовательный проход
        resolve();
        return;
      }
      let timer: NodeJS.Timeout | undefined;
      let done = false;
      const finish = (): void => {
        // Снятый по таймеру поток шлёт `exit` уже после того, как место передано новому.
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve();
      };
      worker.on('message', () => {
        clearTimeout(timer);
        const next = queue.shift();
        if (!next) {
          worker.postMessage('stop');
          return;
        }
        worker.postMessage({ file: next });
        timer = setTimeout(() => {
          if (done) return;
          // Завис на файле: поток снимается, файл остаётся без памяти, место занимает новый поток.
          void worker.terminate();
          done = true;
          if (queue.length > 0) void slot().then(resolve);
          else resolve();
        }, timeoutMs);
        timer.unref();
      });
      worker.once('error', finish);
      worker.once('exit', finish);
    });

  await Promise.all(Array.from({ length: count }, slot));
}
