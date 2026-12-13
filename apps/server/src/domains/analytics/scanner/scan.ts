import { existsSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { Analytics } from '@agentdeck/contracts';
import { buildResult } from './report.ts';
import { scanFile } from './scan-file.ts';
import { parseMissing, POOL_MIN_BYTES } from './memo-pool.ts';
import { collectForeignFiles, entriesOf } from './foreign.ts';
import {
  memoNamespace,
  openMemoStore,
  type FileFacts,
  type MemoStore,
  type TranscriptFile,
} from './memo.ts';
import { emptyTotals } from './totals.ts';
import type { Accumulator, ScanOptions } from './types.ts';

/** Сколько файлов памяти читается наперёд. */
const READ_AHEAD = 16;

/** Обход транскриптов за период и сборка отчёта. */
export async function scanAnalytics(
  projectsDir: string,
  options: ScanOptions,
): Promise<Omit<Analytics, 'runningAgents' | 'topSkills'>> {
  const startedAt = Date.now();
  // days из запроса может прийти мусором (`?days=abc` → NaN). Без защиты since
  // становится NaN, фильтры по времени молча пропускают всё, а сборка отчёта
  // падает на `new Date(NaN).toISOString()` — маршрут отвечает 500. Непонятный
  // ввод трактуем как период по умолчанию.
  const days = Number.isFinite(options.days) ? options.days : 30;
  const since =
    options.since !== undefined && Number.isFinite(options.since)
      ? options.since
      : Date.now() - days * 24 * 60 * 60 * 1000;

  const accumulator: Accumulator = {
    overall: emptyTotals(),
    cost: 0,
    byModel: new Map(),
    byDay: new Map(),
    byProject: new Map(),
    byHour: new Map(),
    sessions: new Map(),
    tools: new Map(),
    sessionTools: new Map(),
    sessionTitles: new Map(),
    unpriced: new Set(),
  };

  const until =
    options.until !== undefined && Number.isFinite(options.until) ? options.until : Date.now();

  const source = options.source;
  const everything = source ? collectForeignFiles(source) : collectTranscripts(projectsDir);
  // Файл, не менявшийся с начала периода, точно не содержит свежих записей.
  const files = everything.filter((file) => file.mtimeMs >= since);
  const entries = source ? entriesOf(source) : undefined;
  const store = memoStoreFor(options, projectsDir);
  if (store && options.memoDir && (options.parseThreads ?? 1) > 1)
    await fillMemoInParallel(
      files,
      store,
      options as ScanOptions & { memoDir: string },
      projectsDir,
    );
  // Память читается с опережением: каждое чтение — миллисекунды диска, а не процессора.
  const ahead = new Map<number, Promise<FileFacts | undefined>>();
  for (let index = 0; index < files.length; index += 1) {
    const file = files[index]!;
    if (store)
      for (let next = index; next < Math.min(index + READ_AHEAD, files.length); next += 1)
        if (!ahead.has(next)) ahead.set(next, store.load(files[next]!));
    const loaded = store ? await ahead.get(index) : undefined;
    ahead.delete(index);
    await scanFile(file, since, until, accumulator, options, entries, store && { store, loaded });
  }
  await store?.flush();
  // Память файлов, которых больше нет, уходит вместе с ними.
  await store?.prune(everything);

  return buildResult(accumulator, options, files.length, Date.now() - startedAt, since, until);
}

/** Файлы без памяти разбираются потоками заранее; обход потом только читает память. */
async function fillMemoInParallel(
  files: TranscriptFile[],
  store: MemoStore,
  options: ScanOptions & { memoDir: string },
  projectsDir: string,
): Promise<void> {
  const known = await Promise.all(files.map((file) => store.has(file)));
  const missing = files.filter((_, index) => !known[index]);
  const bytes = missing.reduce((sum, file) => sum + file.size, 0);
  if (missing.length < 2 || bytes < (options.parseMinBytes ?? POOL_MIN_BYTES)) return;
  await parseMissing(missing, {
    memoDir: options.memoDir,
    namespace: namespaceOf(options, projectsDir),
    source: options.source,
    threads: options.parseThreads ?? 1,
  });
}

/** Память разбора своего источника: Claude у каждого каталога проектов своя, у чужого CLI — по его домам. */
function memoStoreFor(options: ScanOptions, projectsDir: string): MemoStore | undefined {
  if (!options.memoDir) return undefined;
  return openMemoStore(options.memoDir, namespaceOf(options, projectsDir));
}

function namespaceOf(options: ScanOptions, projectsDir: string): string {
  const { source } = options;
  return source ? memoNamespace(source.kind, source.homes) : memoNamespace('claude', [projectsDir]);
}

/**
 * Собирает пути всех транскриптов.
 * Субагенты пишут свой транскрипт отдельно — `<проект>/<сессия>/subagents/
 * agent-*.jsonl` — и тратят те же токены подписки: без них аналитика
 * занижала расход сессии ровно на работу её агентов (решение 10.10). Записи
 * субагента несут `sessionId` родителя и ложатся в его сессию.
 */
function collectTranscripts(projectsDir: string): TranscriptFile[] {
  if (!existsSync(projectsDir)) return [];
  const result: TranscriptFile[] = [];
  const take = (dir: string): void => {
    for (const fileEntry of readdirSync(dir, { withFileTypes: true })) {
      if (!fileEntry.isFile() || !fileEntry.name.endsWith('.jsonl')) continue;
      const filePath = join(dir, fileEntry.name);
      const stats = statSync(filePath);
      result.push({ path: filePath, mtimeMs: stats.mtimeMs, size: stats.size });
    }
  };

  for (const projectEntry of readdirSync(projectsDir, { withFileTypes: true })) {
    if (!projectEntry.isDirectory()) continue;
    const projectPath = join(projectsDir, projectEntry.name);
    take(projectPath);
    for (const sessionEntry of readdirSync(projectPath, { withFileTypes: true })) {
      if (!sessionEntry.isDirectory()) continue;
      const subagents = join(projectPath, sessionEntry.name, 'subagents');
      if (existsSync(subagents)) take(subagents);
    }
  }

  return result;
}
