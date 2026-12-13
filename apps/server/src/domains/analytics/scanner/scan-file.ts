import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
import { ACTIVE_WINDOW_MS, applyAnswer, applyTool, type ApplyContext } from './apply.ts';
import type { Answer, FileFacts, MemoStore, TranscriptFile } from './memo.ts';
import { condense, exactAnswers, parseTranscript, type ParsedFile } from './parse.ts';
import type { Accumulator, RawEntry, ScanOptions } from './types.ts';

/**
 * Один транскрипт в отчёт. Файл читается построчно потоком: их больше тысячи,
 * отдельные весят десятки мегабайт, и читать их целиком в память нельзя.
 *
 * Строки, которые не разбираются, просто пропускаются: транскрипт активной
 * сессии может дописываться прямо во время чтения, и последняя строка
 * оказывается обрезанной — это нормально, а не повод падать.
 *
 * Есть память разбора (`memo.ts`) — файл, не менявшийся с прошлого раза, не
 * читается вовсе: период накладывается на сохранённые факты.
 */

/** Строки транскрипта Claude Code — записи как есть; недописанная строка пропускается. */
export async function* claudeEntries(lines: AsyncIterable<string>): AsyncGenerator<RawEntry> {
  for await (const line of lines) {
    if (!line.trim()) continue;
    try {
      yield JSON.parse(line) as RawEntry;
    } catch {
      // недописанная строка активной сессии
    }
  }
}

/** Построчное чтение файла потоком. */
export function fileLines(path: string): AsyncIterable<string> {
  const stream = createReadStream(path, { encoding: 'utf8' });
  return createInterface({ input: stream, crlfDelay: Infinity });
}

/**
 * Записи одного файла сессии в форме транскрипта Claude Code. Чужой CLI
 * (`foreign.ts`) переводит свои строки в эту же форму — дальше один и тот же
 * учёт: период, повторы ответа, проект, сессия, инструменты.
 */
export type EntrySource = (lines: AsyncIterable<string>) => AsyncIterable<RawEntry>;

/**
 * Ответы из памяти, попавшие в период. `undefined` — граница периода режет
 * хотя бы один ответ между его строками: тогда победитель и порядок учёта зависят
 * от строк внутри периода, а их в памяти нет, и файл надо разобрать заново.
 */
function answersInPeriod(answers: Answer[], since: number, until: number): Answer[] | undefined {
  const inside: Answer[] = [];
  for (const answer of answers) {
    const time = new Date(answer.stamp).getTime();
    const first = time - answer.before;
    const last = time + answer.after;
    if (first >= since && last <= until) inside.push(answer);
    else if (last < since || first > until) continue;
    else return undefined;
  }
  return inside;
}

export async function scanFile(
  file: TranscriptFile,
  since: number,
  until: number,
  acc: Accumulator,
  options: Pick<ScanOptions, 'pricing' | 'pricingEntries' | 'strictPricing'>,
  source: EntrySource = claudeEntries,
  memo?: { store: MemoStore; loaded: FileFacts | undefined },
): Promise<void> {
  const isActive = Date.now() - file.mtimeMs < ACTIVE_WINDOW_MS;
  let parsed: ParsedFile | undefined;
  const parse = async (): Promise<ParsedFile> =>
    (parsed ??= await parseTranscript(file.path, source(fileLines(file.path))));

  let facts = memo?.loaded;
  if (memo && !facts) {
    facts = condense(await parse());
    await memo.store.save(file, facts);
  }

  let answers = facts ? answersInPeriod(facts.answers, since, until) : undefined;
  if (!facts || !answers) {
    const whole = await parse();
    answers = exactAnswers(whole, since, until);
    facts = { titles: whole.titles, tools: whole.tools, answers };
  }

  const ctx: ApplyContext = { acc, filePath: file.path, isActive, options };
  for (const [key, title] of facts.titles) acc.sessionTitles.set(key, title);
  for (const call of facts.tools)
    if (call.time >= since && call.time <= until) applyTool(ctx, call);
  for (const answer of answers) applyAnswer(ctx, answer);
}
