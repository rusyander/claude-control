import { createHash } from 'node:crypto';
import { closeSync, fstatSync, openSync, readFileSync, readSync } from 'node:fs';

/**
 * Заметка «агент закончил ход и ждёт ответа» своего моста агента в Telegram (хук
 * конца хода в настройках Claude Code). Панель о сессии вне себя молчит, только
 * если эта заметка о ТОМ ЖЕ ходе правда ушла: правило моста уже правила панели
 * («Жду отмашки…» панель считает ожиданием, мост — нет), и молчание по одному
 * факту «мост стоит» оставляло такие ходы без единого сообщения.
 *
 * Правило — построчная копия моста (`blockingQuestion`, `lastAssistantText`):
 * хук живёт вне репозитория и импортировать его нельзя. Сверку с живым мостом
 * держит `stop-note-mirror.test.ts`. Ушла ли заметка — по записи, которую мост
 * делает перед отправкой (`cache/telegram-stop-note.json`: сессия → отпечаток
 * вопроса). Записи нет, отпечаток другой, файл не прочесть — заметки не было, и
 * «Агент ждёт вас» шлёт панель: дубль лучше потери.
 */

const EXCERPT_MAX = 900;
const TAIL_BYTES = 256 * 1024;
const WAITING =
  /(жд[уё]\S*\s+(?:ваш\S*\s+)?(?:ответ|решени|подтвержд|выбор)|нуж(?:но|ен|на)\s+ваш\S*\s+(?:ответ|решени|подтвержд|выбор|разрешени)|решать\s+вам|на\s+ваше\s+усмотрение|подтвердите|разрешите|выберите|ответьте)/i;

/** Вопрос, которым кончается текст, или `null` — копия правила моста. */
export function blockingQuestion(text: string): string | null {
  const prose = String(text || '')
    .replace(/```[\s\S]*?```/g, '\n')
    .replace(/`[^`\n]*`/g, ' ')
    .replace(/https?:\/\/\S+/g, ' ');
  const lines = prose
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => /[A-Za-zА-Яа-яЁё]/.test(line));
  const last = lines.slice(-6);
  const asks = last.some(
    (line) =>
      /[A-Za-zА-Яа-яЁё0-9»"')\]*_]\s*\?(?=\s|[»"')\]*_]|$)/.test(line) || WAITING.test(line),
  );
  if (!asks) return null;
  const excerpt = last.join('\n');
  return excerpt.length > EXCERPT_MAX ? `…${excerpt.slice(-(EXCERPT_MAX - 1))}` : excerpt;
}

/** Текст последней реплики агента в хвосте транскрипта — копия правила моста. */
export function lastAssistantText(transcript: string): string {
  let tail: string;
  try {
    const fd = openSync(transcript, 'r');
    try {
      const size = fstatSync(fd).size;
      const start = Math.max(0, size - TAIL_BYTES);
      const buffer = Buffer.alloc(Math.min(size, TAIL_BYTES));
      readSync(fd, buffer, 0, buffer.length, start);
      tail = buffer.toString('utf8');
    } finally {
      closeSync(fd);
    }
  } catch {
    return '';
  }
  const lines = tail.split('\n').filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    let record: { type?: unknown; message?: { content?: unknown } } | undefined;
    try {
      record = JSON.parse(lines[i] as string) as typeof record;
    } catch {
      continue;
    }
    if (record?.type === 'user') return '';
    if (record?.type !== 'assistant') continue;
    const content = record.message?.content;
    const parts = Array.isArray(content) ? (content as { type?: unknown; text?: unknown }[]) : [];
    const text = parts
      .filter((part) => part?.type === 'text' && typeof part.text === 'string')
      .map((part) => part.text as string)
      .join('\n')
      .trim();
    if (text) return text;
  }
  return '';
}

/** Отпечаток вопроса в записи моста. */
export function noteHash(question: string): string {
  return createHash('sha1').update(question).digest('hex').slice(0, 16);
}

/** Ушла ли заметка моста о последнем ходе сессии (`cacheFile` — запись моста). */
export function stopNoteSent(cacheFile: string, sessionId: string, transcript: string): boolean {
  const question = blockingQuestion(lastAssistantText(transcript));
  if (!question) return false;
  try {
    const seen = JSON.parse(readFileSync(cacheFile, 'utf8')) as Record<string, unknown> | null;
    return seen?.[sessionId] === noteHash(question);
  } catch {
    return false;
  }
}
