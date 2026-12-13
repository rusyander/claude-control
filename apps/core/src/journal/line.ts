import { createHash } from 'node:crypto';
import { dataSchemaFor, JOURNAL_VERSION } from '@agentdeck/contracts/core/journal';
import type { MaskFn } from './journal.types.ts';

/**
 * Строка журнала: цепочка хешей и маска секретов (01 §Journal).
 *
 * Цепочка `h_n = sha256(h_{n-1} ‖ "\n" ‖ line_n)` идёт по байтам строки, как она лежит на диске
 * (до апкаста), начало — `sha256("agentdeck-journal:" + taskId)`. Снимок хранит `h` своей
 * строки: снимок, чей `h` не совпал с цепочкой, не используется — полная перемотка (R:S3-06).
 */

export function genesisHash(taskId: string): string {
  return createHash('sha256').update(`agentdeck-journal:${taskId}`).digest('hex');
}

export function chainHash(previous: string, lineText: string): string {
  return createHash('sha256').update(previous).update('\n').update(lineText).digest('hex');
}

export function sha256OfText(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

/**
 * Маска по всем строкам данных (ключи объекта — имена полей схемы, их не трогаем).
 * `keep` — поля-ключи свёртки вида (`JOURNAL_KEY_FIELDS`): строка в поле ВЕРХНЕГО уровня, чьё значение
 * ровно названного вида, остаётся как есть и в счёт не идёт; всё прочее — как всегда.
 */
export function maskData(
  data: unknown,
  mask: MaskFn,
  keep?: Readonly<Record<string, RegExp>>,
): { data: unknown; count: number } {
  let count = 0;
  const walk = (value: unknown): unknown => {
    if (typeof value === 'string') {
      const masked = mask(value);
      count += masked.count;
      return masked.text;
    }
    if (Array.isArray(value)) return value.map(walk);
    if (value && typeof value === 'object') {
      return Object.fromEntries(
        Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, walk(v)]),
      );
    }
    return value;
  };
  const out =
    keep && data && typeof data === 'object' && !Array.isArray(data)
      ? Object.fromEntries(
          Object.entries(data as Record<string, unknown>).map(([k, v]) => [
            k,
            typeof v === 'string' && keep[k]?.test(v) ? v : walk(v),
          ]),
        )
      : walk(data);
  return { data: out, count };
}

/** Данные вида по строгой схеме версии; ответ — список проблем (пусто — годится). */
export function validateData(kind: string, data: unknown, v: number = JOURNAL_VERSION): string[] {
  const schema = dataSchemaFor(v, kind);
  if (!schema) return [`unknown kind ${kind} in v${v}`];
  const parsed = schema.safeParse(data);
  if (parsed.success) return [];
  return parsed.error.issues.map((issue) => issueText(issue, '(data)'));
}

/**
 * Проблема схемы строкой. Лишний ключ zod называет `Unrecognized key: "losses"` — маска секретов
 * читает это как присваивание `key: "<значение>"` и прячет имя поля, а с ним и причину отказа
 * (cli-x7-001: отказ сеанса дошёл до панели как `key: "••••••"`). Поэтому лишние поля — своими словами.
 */
export function issueText(
  issue: { path: PropertyKey[]; message: string; code?: string; keys?: string[] },
  root: string,
): string {
  const where = issue.path.map(String).join('.') || root;
  if (issue.code === 'unrecognized_keys' && issue.keys?.length) {
    return `${where}: unrecognized field ${issue.keys.join(', ')}`;
  }
  return `${where}: ${issue.message}`;
}
