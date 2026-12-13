import { join } from 'node:path';
import {
  JOURNAL_VERSION,
  journalLineSchema,
  type JournalLine,
} from '@agentdeck/contracts/core/journal';
import { readBytesSync } from '../platform/safe-io/files.ts';
import { readAfterKnownPrefixSync, type ReadAfter } from '../platform/safe-io/read-after.ts';
import { chainHash, genesisHash, sha256OfText, validateData } from './line.ts';
import { JournalCorruptError, TASK_FILES } from './journal.types.ts';
import { upcastToCurrent, type RawLine } from './upcast.ts';

/**
 * Чтение журнала задачи: строки по порядку, цепочка хешей, артефакты по sha256, апкаст к
 * текущей версии. Без свёртки — сворачивает только `resume()` и вид для чтения (P11).
 * Оборванный хвост (крах посреди записи) читатель не режет — пропускает и сообщает его размер;
 * режет только владелец аренды при открытии (`journal.repaired`).
 */

export interface ReadResult {
  lines: JournalLine[];
  /** `hashes[i]` — цепочка после строки `seq = i + 1`. */
  hashes: string[];
  lastHash: string;
  tornBytes: number;
}

/**
 * Разобранное начало журнала: строки до последнего полного перевода строки, их цепочка и байты
 * последней строки — по ним следующее чтение узнаёт, что начало на месте, и дочитывает только
 * дописанный хвост. Настоящий прогон этапа 13 (ts-s-01e): панель опрашивала вид каждой задачи,
 * ядро на каждый опрос заново читало и разбирало схемой весь журнал (1359 строк — 72 мс), цикл
 * событий стоял секундами, чтения git и ключ дерева отваливались по сроку.
 */
interface Parsed {
  ino: bigint;
  /** Байт сразу за последним полным переводом строки. */
  end: number;
  /** Последняя полная строка с её переводом строки — сверка начала перед дочитыванием. */
  lastLine: Buffer;
  lines: JournalLine[];
  hashes: string[];
  lastHash: string;
}

/** Журналов в памяти: живые задачи ядра и те, что смотрит панель; самый давний уходит первым. */
const PARSED_MAX = 16;
const prefixes = new Map<string, Parsed>();

function remember(path: string, entry: Parsed): void {
  prefixes.delete(path);
  prefixes.set(path, entry);
  if (prefixes.size > PARSED_MAX) prefixes.delete(prefixes.keys().next().value as string);
}

/** Сбросить разобранные начала (тест, восстановление журнала из копии). */
export function forgetParsedJournals(): void {
  prefixes.clear();
}

/**
 * Байты журнала с `from`, если начало до `from` — то же, что разобрано (тот же файл, последняя
 * строка на своём месте); иначе — весь файл (`from` = 0). `absent` — файла нет. Сам файл читает
 * платформа: `node:fs` ядру вне неё закрыт.
 */
function readFrom(path: string, known: Parsed | undefined): ReadAfter {
  return readAfterKnownPrefixSync(
    path,
    known && { ino: known.ino, end: known.end, tail: known.lastLine },
  );
}

export function readJournalLines(dir: string, taskId: string): ReadResult {
  const path = join(dir, TASK_FILES.journal);
  const genesis = genesisHash(taskId);
  const known = prefixes.get(path);
  let read: ReturnType<typeof readFrom>;
  try {
    read = readFrom(path, known);
  } catch (error) {
    throw new Error(
      `journal unreadable: ${(error as NodeJS.ErrnoException).code ?? 'error'}: ${(error as Error).message}`,
      { cause: error },
    );
  }
  if ('absent' in read) {
    prefixes.delete(path);
    return { lines: [], hashes: [], lastHash: genesis, tornBytes: 0 };
  }
  const base = read.from > 0 && known ? known : undefined;
  const bytes = read.bytes;
  const end = bytes.lastIndexOf(0x0a) + 1;
  const tornBytes = bytes.length - end;
  const lines: JournalLine[] = base ? base.lines.slice() : [];
  const hashes: string[] = base ? base.hashes.slice() : [];
  let hash = base ? base.lastHash : genesis;
  let seq = lines.length;
  let lastStart = -1;
  let offset = 0;
  for (const raw of bytes.subarray(0, end).toString('utf8').split('\n')) {
    const at = offset;
    offset += Buffer.byteLength(raw, 'utf8') + 1;
    if (raw === '') continue;
    seq += 1;
    hash = chainHash(hash, raw);
    hashes.push(hash);
    lines.push(Object.freeze(parseLine(dir, raw, seq)));
    lastStart = at;
  }
  if (lines.length > 0) {
    remember(path, {
      ino: read.ino,
      end: read.from + end,
      lastLine:
        lastStart >= 0 ? Buffer.from(bytes.subarray(lastStart, end)) : (base as Parsed).lastLine,
      lines: lines.slice(),
      hashes: hashes.slice(),
      lastHash: hash,
    });
  } else prefixes.delete(path);
  return { lines, hashes, lastHash: hash, tornBytes };
}

function parseLine(dir: string, raw: string, expectedSeq: number): JournalLine {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new JournalCorruptError(expectedSeq, 'not JSON');
  }
  const envelope = journalLineSchema.safeParse(parsed);
  if (!envelope.success)
    throw new JournalCorruptError(expectedSeq, envelope.error.issues[0]?.message ?? 'envelope');
  const line = envelope.data;
  if (line.seq !== expectedSeq)
    throw new JournalCorruptError(expectedSeq, `seq gap: found ${line.seq}`);
  let data: unknown = line.data;
  if (line.dataRef) data = readArtifact(dir, line.dataRef.sha256, expectedSeq);
  const ownIssues = validateData(line.kind, data, line.v);
  if (ownIssues.length)
    throw new JournalCorruptError(expectedSeq, `v${line.v} ${line.kind}: ${ownIssues[0]}`);
  const { dataRef: _ref, ...rest } = line;
  let current: RawLine;
  try {
    current = upcastToCurrent({ ...rest, data } as RawLine);
  } catch (error) {
    throw new JournalCorruptError(expectedSeq, (error as Error).message);
  }
  const issues = validateData(current.kind, current.data, JOURNAL_VERSION);
  if (issues.length)
    throw new JournalCorruptError(expectedSeq, `upcast ${current.kind}: ${issues[0]}`);
  return current as unknown as JournalLine;
}

function readArtifact(dir: string, sha: string, seq: number): unknown {
  const read = readBytesSync(join(dir, TASK_FILES.artifacts, `${sha}.json`));
  if (!('value' in read)) throw new JournalCorruptError(seq, `artifact ${sha} missing`);
  const text = read.value.toString('utf8');
  if (sha256OfText(text) !== sha)
    throw new JournalCorruptError(seq, `artifact ${sha} hash mismatch`);
  try {
    return JSON.parse(text);
  } catch {
    // Как и любой другой сбой чтения — порча с номером строки, не сырой SyntaxError (F-103).
    throw new JournalCorruptError(seq, `artifact ${sha} is not JSON`);
  }
}
