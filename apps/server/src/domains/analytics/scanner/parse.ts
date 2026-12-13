import { sessionKey } from './apply.ts';
import type { Answer, FileFacts, ToolCall } from './memo.ts';
import { cacheCreationTokens } from './totals.ts';
import type { RawEntry } from './types.ts';

/**
 * Разбор одного транскрипта БЕЗ периода: строки читаются потоком, а из каждой
 * берётся то, что нужно отчёту. Период накладывается позже и на готовые факты
 * (`exactAnswers`), поэтому один разбор годится любому периоду.
 */

/**
 * Строка ответа модели. Ответ — несколько строк (Claude Code пишет строку на блок
 * ответа и в каждой повторяет usage, а `output_tokens` дописывается по мере
 * генерации), поэтому из группы строк с одним ключом учитывается одна — с
 * наибольшим выходом, при равенстве последняя.
 */
interface Line {
  /** `message.id|requestId` или `null` у старых транскриптов без этих полей. */
  key: string | null;
  time: number;
  /** Свой cwd записи — резерв, если у файла нет проекта запуска. */
  entryCwd: string | undefined;
  answer: Omit<Answer, 'cwd' | 'before' | 'after'>;
  /** Проект, как он был известен в момент строки — для ответов без ключа. */
  cwdNow: string;
}

export interface ParsedFile {
  /** Проект сессии — cwd ПЕРВОЙ записи файла, до всякого отбора по периоду. */
  launchCwd: string | undefined;
  titles: Array<[string, string]>;
  tools: ToolCall[];
  /** Все строки ответов с разбираемой меткой времени, в порядке файла. */
  lines: Line[];
}

export async function parseTranscript(
  path: string,
  entries: AsyncIterable<RawEntry>,
): Promise<ParsedFile> {
  const titles = new Map<string, string>();
  const tools: ToolCall[] = [];
  const lines: Line[] = [];
  /**
   * Проект сессии — каталог, из которого её запустили: cwd ПЕРВОЙ записи файла.
   * У каждой строки свой cwd, и он меняется с каждым `cd` агента внутри сессии;
   * считать проектом cwd строки значило рассыпать один разговор на десятки
   * «проектов» вроде `node_modules/x/dist` и учитывать сессию в каждом из них
   * (замер на реальном ~/.claude: 64 «проекта» из 13 файлов за день).
   */
  let launchCwd: string | undefined;

  for await (const entry of entries) {
    launchCwd ??= entry.cwd;

    // Заголовок разговора лежит в записи без метки времени, поэтому читается ДО
    // отсечки по времени: иначе он не доберётся ни до одной сессии. Побеждает
    // последний — CLI переименовывает разговор по мере работы.
    if (entry.type === 'ai-title' && entry.aiTitle) {
      titles.set(sessionKey(entry.sessionId, path), entry.aiTitle);
      continue;
    }

    // Запись без разбираемой метки времени в период поместить нельзя, поэтому она
    // не учитывается нигде.
    const stamp = entry.timestamp;
    if (!stamp) continue;
    const time = new Date(stamp).getTime();
    if (Number.isNaN(time)) continue;

    for (const part of entry.message?.content ?? []) {
      if (part.type !== 'tool_use' || !part.name) continue;
      tools.push({ time, sessionId: entry.sessionId ?? undefined, name: part.name });
    }

    const usage = entry.message?.usage;
    if (entry.type !== 'assistant' || !usage) continue;

    // Один ответ модели = message.id + requestId. У старых транскриптов этих
    // полей нет — такие считаем сразу и по строке, как раньше, иначе молча
    // потеряли бы всю их историю.
    const responseKey = `${entry.message?.id ?? ''}|${entry.requestId ?? ''}`;
    lines.push({
      key: responseKey === '|' ? null : responseKey,
      time,
      entryCwd: entry.cwd,
      cwdNow: launchCwd ?? entry.cwd ?? 'unknown',
      answer: {
        stamp,
        model: entry.message?.model ?? 'unknown',
        sessionId: entry.sessionId ?? undefined,
        branch: entry.gitBranch,
        input: usage.input_tokens ?? 0,
        output: usage.output_tokens ?? 0,
        cacheRead: usage.cache_read_input_tokens ?? 0,
        cacheCreation: cacheCreationTokens(usage),
        cache1h: usage.cache_creation?.ephemeral_1h_input_tokens ?? 0,
      },
    });
  }

  return { launchCwd, titles: [...titles], tools, lines };
}

/**
 * Строки, которые учитываются, в порядке учёта: сперва ответы без ключа (по
 * строкам), затем по одной победившей строке на ключ — в порядке первой строки
 * ключа. Строка вне периода отбрасывается ДО отбора победителя среди повторов,
 * как и всегда: граница между строками одного ответа оставляет побеждать лучшую
 * из оставшихся. Порядок вставки в `Map` сохраняется, а от порядка учёта зависят
 * «последняя активность» сессии и проекта.
 */
function counted(parsed: ParsedFile, since: number, until: number): Line[] {
  const immediate: Line[] = [];
  const pending = new Map<string, Line>();
  for (const line of parsed.lines) {
    if (line.time < since || line.time > until) continue;
    if (line.key === null) {
      immediate.push(line);
      continue;
    }
    const best = pending.get(line.key);
    if (!best || line.answer.output >= best.answer.output) pending.set(line.key, line);
  }
  return [...immediate, ...pending.values()];
}

/** Ответ строки: проект ответа с ключом — проект запуска файла, известный лишь в конце. */
function answerOf(parsed: ParsedFile, line: Line, before: number, after: number): Answer {
  const cwd = line.key === null ? line.cwdNow : (parsed.launchCwd ?? line.entryCwd ?? 'unknown');
  return { ...line.answer, cwd, before, after };
}

/** Ответы периода в порядке учёта — ровно то, что считал бы построчный обход. */
export function exactAnswers(parsed: ParsedFile, since: number, until: number): Answer[] {
  return counted(parsed, since, until).map((line) => answerOf(parsed, line, 0, 0));
}

/**
 * Факты для памяти: ответы ВСЕГО файла плюс границы меток времени каждого
 * ответа — по ним отчёт узнаёт ответ, разрезанный границей периода.
 */
export function condense(parsed: ParsedFile): FileFacts {
  const spans = new Map<string, { low: number; high: number }>();
  for (const line of parsed.lines) {
    if (line.key === null) continue;
    const span = spans.get(line.key);
    if (!span) spans.set(line.key, { low: line.time, high: line.time });
    else {
      if (line.time < span.low) span.low = line.time;
      if (line.time > span.high) span.high = line.time;
    }
  }
  const answers = counted(parsed, -Infinity, Infinity).map((line) => {
    const span = line.key === null ? undefined : spans.get(line.key);
    return answerOf(
      parsed,
      line,
      span ? line.time - span.low : 0,
      span ? span.high - line.time : 0,
    );
  });
  return { titles: parsed.titles, tools: parsed.tools, answers };
}
