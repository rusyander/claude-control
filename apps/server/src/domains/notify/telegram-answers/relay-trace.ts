/**
 * След вопросов, которые держит хук панели (терминал, VS Code): одна строка
 * JSONL на веху — зарегистрирован, отправлен в Telegram, нажат, решён, закрыт,
 * отпущен. Разбор «ответ из Telegram дошёл до сессии через 3 минуты» у личного
 * моста владельца (14.11) решил именно такой след: видно, где встало — хук не
 * видел нажатия или CLI не взял решение.
 *
 * В строке только вид вехи, первые 8 знаков id вызова и сессии, причина и
 * миллисекунды. Ни текста вопроса, ни ввода, ни токена — файл можно отдать
 * для разбора как есть. Любой сбой записи глотается: след — диагностика.
 */
import { appendFileSync, mkdirSync, renameSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';

/** Больше — текущий файл уходит в `.1`, прежний `.1` пропадает. */
export const RELAY_TRACE_MAX_BYTES = 1024 * 1024;

/**
 * `watched` — мост агента следит за вызовом (ждёт его без пометки хука панели: значит, прислал
 * вопрос сам), `yielded` — вопрос шлёт мост (панель не покрывала, когда он решал, и его слежка
 * пришла), `unconfirmed` — слежки моста к сроку нет (мост пропустил вопрос по причине своей
 * сессии), шлёт панель; `bridge-lost` — мост, которому вопрос уступлен, перестал следить за
 * вызовом и не вернулся (умер до ответа), шлёт панель; `watch-summary` — вопрос решён: сколько
 * раз мост ждал вызов (`count`) и самый долгий разрыв между ожиданиями (`ms`); `undelivered` —
 * опрос встал (409, 401), а уступленный панели вопрос отправить не вышло.
 */
export type RelayTraceMilestone =
  | 'registered'
  | 'sent'
  | 'pressed'
  | 'decided'
  | 'closed'
  | 'released'
  | 'watched'
  | 'watch-summary'
  | 'yielded'
  | 'unconfirmed'
  | 'bridge-lost'
  | 'undelivered';

export interface RelayTraceFacts {
  toolUseId: string;
  sessionId?: string;
  /** Кто отпустил или чем закрыто: `pc`, `elsewhere`, вид пропажи. */
  by?: string;
  /** Сколько прошло от регистрации или отправки, мс; у `watch-summary` — самый долгий разрыв. */
  ms?: number;
  /** Сколько раз мост ждал вызов (`watch-summary`). */
  count?: number;
}

export type RelayTrace = (event: RelayTraceMilestone, facts: RelayTraceFacts) => void;

export const relayTraceFileOf = (appData: string): string =>
  join(appData, 'logs', 'telegram-relay.jsonl');

const short = (value: string | undefined): string | undefined =>
  value ? value.replace(/[^\w-]/g, '').slice(0, 8) : undefined;

/** Писатель следа в `<каталог данных>/logs/telegram-relay.jsonl`. */
export function createRelayTrace(appData: () => string, now: () => number = Date.now): RelayTrace {
  return (event, facts) => {
    try {
      const file = relayTraceFileOf(appData());
      mkdirSync(dirname(file), { recursive: true });
      try {
        if (statSync(file).size >= RELAY_TRACE_MAX_BYTES) renameSync(file, `${file}.1`);
      } catch {
        // Файла ещё нет — поворачивать нечего.
      }
      const line = {
        at: new Date(now()).toISOString(),
        event,
        toolUseId8: short(facts.toolUseId),
        ...(facts.sessionId ? { session8: short(facts.sessionId) } : {}),
        ...(facts.by ? { by: facts.by.replace(/[^\w-]/g, '').slice(0, 24) } : {}),
        ...(typeof facts.ms === 'number' && Number.isFinite(facts.ms)
          ? { ms: Math.max(0, Math.round(facts.ms)) }
          : {}),
        ...(typeof facts.count === 'number' && Number.isFinite(facts.count)
          ? { count: Math.max(0, Math.round(facts.count)) }
          : {}),
      };
      appendFileSync(file, `${JSON.stringify(line)}\n`);
    } catch {
      // След никогда не ломает доставку.
    }
  };
}
