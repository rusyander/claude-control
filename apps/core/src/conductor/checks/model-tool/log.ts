import type { Fact } from '@agentdeck/contracts/core/facts';
import type { CheckRequest } from '@agentdeck/contracts/core/records';
import type { CheckService } from '../request.ts';
import type { CheckLogRefusal, CheckLogWindow, Mask, ModelCheckUnit, UnitBody } from './types.ts';

/**
 * Вывод записи модель читает не по пути файла: хранилище лежит в git-каталоге копии — команды его
 * не открывают, а Read не видит вне копии (03:94). Красная единица без названных падений несёт хвост
 * своего журнала, а `check {recordId, from}` отдаёт строки журнала окном (`readCheckLog`).
 */

/** Хвост в выдержке: 40 строк, не больше 2000 знаков из последних 8 КБ журнала. */
const TAIL_WINDOW_CHARS = 8_192;
const TAIL_LINES = 40;
const TAIL_CAP = 2_000;
/** Окно чтения: 80 строк, не больше 4000 знаков. */
const WINDOW_LINES = 80;
const WINDOW_CAP = 4_000;

/** Строки журнала без пустого хвоста после последнего перевода строки. */
function linesOf(text: string): string[] {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

/** Причина отказа хранилища для модели: путь файла в тексте ошибки ей не нужен и не читается. */
function unreadable(fact: Exclude<Fact<string>, { value: string }>): string {
  if (!('unknown' in fact)) return 'record or log not found';
  return fact.unknown.replace(/(?:[A-Za-z]:)?[\\/][^\s'"`]+/g, '<path>');
}

/**
 * Хвост журнала для модели: последние 40 строк из последних 8 КБ, маска ДО среза в 2000 знаков
 * (срез посреди ключа оставил бы хвост, который детектор не узнает); срез по границе строки.
 * `from` — номер первой оставшейся строки журнала.
 */
function tailOf(log: string, mask: Mask): { text: string; from: number } | null {
  const lines = linesOf(log);
  let window = lines.slice(-TAIL_LINES);
  while (window.length > 1 && window.join('\n').length > TAIL_WINDOW_CHARS)
    window = window.slice(1);
  let kept = mask(window.join('\n').slice(-TAIL_WINDOW_CHARS)).split('\n');
  while (kept.length > 1 && kept.join('\n').length > TAIL_CAP) kept = kept.slice(1);
  const text = kept.join('\n').slice(-TAIL_CAP);
  if (text.trim() === '') return null;
  return { text, from: Math.max(0, lines.length - kept.length) };
}

/**
 * Красная единица без названных падений: хвост журнала записи. Журнал не читается — единица
 * остаётся как есть, причина получает строку `log unreadable: …` (без пути файла).
 */
export function withTail(
  service: Pick<CheckService, 'log'>,
  req: CheckRequest,
  unit: UnitBody,
  mask: Mask,
): ModelCheckUnit {
  const plain: ModelCheckUnit = { ...unit, logTail: null, tailFrom: null };
  if (unit.recordId === null || unit.verdict === 'pass' || unit.verdict === 'pass-flaky')
    return plain;
  if (unit.failing.length > 0) return plain;
  const got = service.log(req, unit.recordId);
  if (!('value' in got))
    return {
      ...plain,
      reason: `${unit.reason ? `${unit.reason}; ` : ''}log unreadable: ${unreadable(got)}`,
    };
  const tail = tailOf(got.value, mask);
  return tail ? { ...plain, logTail: tail.text, tailFrom: tail.from } : plain;
}

/**
 * Строки журнала записи окном от `from` (`check {recordId, from}`): весь журнал под маской, потом окно
 * в 80 строк и 4000 знаков по границе строки; `next` — номер следующей строки, `null` в конце.
 * Нечитаемое хранилище, запись или журнал — `no-verdict` с причиной, пути файла нет.
 */
export function readCheckLog(
  service: Pick<CheckService, 'log'>,
  req: CheckRequest,
  call: { recordId: string; from?: number },
  mask: Mask,
): CheckLogWindow | CheckLogRefusal {
  const got = service.log(req, call.recordId);
  if (!('value' in got))
    return { verdict: 'no-verdict', reason: `log unreadable: ${unreadable(got)}` };
  const lines = linesOf(mask(got.value));
  const from = call.from ?? 0;
  const picked: string[] = [];
  let used = 0;
  for (const line of lines.slice(from, from + WINDOW_LINES)) {
    const add = line.length + (picked.length > 0 ? 1 : 0);
    if (used + add > WINDOW_CAP) {
      // Одна строка длиннее окна: берётся её начало, иначе чтение застряло бы на этой строке.
      if (picked.length === 0) picked.push(`${line.slice(0, WINDOW_CAP)} […line cut]`);
      break;
    }
    picked.push(line);
    used += add;
  }
  const end = from + picked.length;
  return {
    recordId: call.recordId,
    from,
    text: picked.join('\n'),
    next: end < lines.length ? end : null,
  };
}
