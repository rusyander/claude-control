// Первым: у рабочего потока свои модули, починка fs.rmSync главного потока сюда не доходит.
import '../../../lib/fs-repair.ts';
import { parentPort, threadId, workerData } from 'node:worker_threads';
import { scanAnalytics } from './scan.ts';
import type { ScanOptions } from './types.ts';

/**
 * Точка входа рабочего потока обхода (`off-thread.ts`). Обход одним куском
 * занимает процессор секунды и минуты; на потоке сервера он стоял бы поперёк
 * всех остальных запросов панели. Здесь он делает то же, что в процессе, и
 * отдаёт готовый отчёт сообщением.
 */
const { projectsDir, options } = workerData as { projectsDir: string; options: ScanOptions };

scanAnalytics(projectsDir, options).then(
  (data) => parentPort?.postMessage({ ok: true, data, threadId }),
  (error: unknown) =>
    parentPort?.postMessage({
      ok: false,
      message: error instanceof Error ? error.message : String(error),
      stack: error instanceof Error ? error.stack : undefined,
    }),
);
