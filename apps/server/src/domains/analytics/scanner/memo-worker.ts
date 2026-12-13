// Первым: у рабочего потока свои модули, починка fs.rmSync главного потока сюда не доходит.
import '../../../lib/fs-repair.ts';
import { parentPort, workerData } from 'node:worker_threads';
import { entriesOf } from './foreign.ts';
import { openMemoStore, type TranscriptFile } from './memo.ts';
import { condense, parseTranscript } from './parse.ts';
import { claudeEntries, fileLines } from './scan-file.ts';
import type { ForeignSource } from './types.ts';

/**
 * Рабочий поток разбора (`memo-pool.ts`): получает файл, разбирает его целиком,
 * кладёт в память и просит следующий. Отчёта не собирает — только заполняет
 * память, из которой его потом соберёт обход.
 */
const { memoDir, namespace, source } = workerData as {
  memoDir: string;
  namespace: string;
  source: ForeignSource | undefined;
};
const store = openMemoStore(memoDir, namespace);
const entries = source ? entriesOf(source) : claudeEntries;

parentPort?.on('message', async (message: { file: TranscriptFile } | 'stop') => {
  if (message === 'stop') {
    await store.flush();
    parentPort?.close();
    return;
  }
  try {
    const parsed = await parseTranscript(message.file.path, entries(fileLines(message.file.path)));
    await store.save(message.file, condense(parsed));
    await store.flush();
  } catch {
    // файл пропал или не читается: обход разберёт его сам и скажет об ошибке там
  }
  parentPort?.postMessage('next');
});
parentPort?.postMessage('next');
