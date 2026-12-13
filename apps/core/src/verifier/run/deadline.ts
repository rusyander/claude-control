import { p95 } from '../../lib/stats.ts';

/**
 * Срок прогона (01: «running: learned p95 × 3»). Выученные длительности — `ms` прошлых записей
 * той же проверки и единицы (без пауз, P43). Нет истории — щедрый срок по умолчанию: обрезать
 * впервые увиденную проверку значило бы назвать медленную красной. Нижняя граница защищает
 * быстрые проверки от шума машины под нагрузкой.
 */

export const DEFAULT_DEADLINE_MS = 30 * 60_000;
export const MIN_DEADLINE_MS = 60_000;
export const DEADLINE_FACTOR = 3;

/** Потолок удвоения после снятых прогонов: висящий набор не держит слот сутками. */
export const MAX_DEADLINE_MS = 6 * 3_600_000;

/**
 * `abortedMs` — длительности снятых прогонов (срок, отмена): снятый на T шёл дольше T, поэтому
 * следующий срок не меньше 2T (A1r3-F08). Без этого проверка дольше умолчания резалась на каждом
 * ключе и не заканчивалась никогда — снятый прогон без вердикта в выученные не попадал.
 */
export function deadlineOf(
  learnedMs: readonly number[],
  abortedMs: readonly number[] = [],
  declaredMs?: number,
): { ms: number; basis: string } {
  const p = p95(learnedMs);
  // Без истории бюджет CI (`timeout-minutes`) поднимает умолчание: набор, которому CI даёт
  // 40 минут, не режется на 30-й (s13 dry F3a); укоротить щедрое умолчание он не может.
  const declared =
    declaredMs !== undefined && Number.isFinite(declaredMs) && declaredMs > DEFAULT_DEADLINE_MS
      ? Math.min(MAX_DEADLINE_MS, declaredMs)
      : null;
  const base =
    p === null
      ? declared !== null
        ? { ms: declared, basis: `no history: CI timeout-minutes ${declared / 60_000}` }
        : { ms: DEFAULT_DEADLINE_MS, basis: 'no history: default' }
      : {
          ms: Math.max(MIN_DEADLINE_MS, Math.ceil(p * DEADLINE_FACTOR)),
          basis: `p95 ${p} ms × ${DEADLINE_FACTOR} over ${learnedMs.length} runs`,
        };
  const cut = abortedMs.filter((n) => Number.isFinite(n) && n > 0);
  if (cut.length === 0) return base;
  const floor = Math.min(MAX_DEADLINE_MS, 2 * Math.max(...cut));
  return floor > base.ms
    ? { ms: floor, basis: `${base.basis}; raised to 2× the longest aborted run (${cut.length})` }
    : base;
}
