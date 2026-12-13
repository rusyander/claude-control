import type { JournalLine } from '@agentdeck/contracts/core/journal';

/** Строка журнала хода, кончившегося ошибкой маршрута: subject — шаг, detail — «k/N: текст …». */
export const TURN_ROUTE_FAILED_SIGNAL = 'turn-route-failed';

/**
 * Строки шага, после которых счёт сбоев маршрута подряд начинается заново: запуск шага, чистый ход,
 * судимый напоминанием или заявлением, слово человека, дошедшее до сессии (доставка идёт только в
 * чистый ход). Чистый ход без такой строки журнал не видит — счёт после перезапуска выйдет больше,
 * и тогда шаг кончится `no-route` раньше; меньше он не выйдет никогда.
 */
const RESET_KINDS = new Set(['step.started', 'step.claimed', 'step.reminded', 'message.delivered']);

function stepOf(line: JournalLine): string | undefined {
  return line.stepId ?? (line.data as { stepId?: string } | null)?.stepId;
}

/**
 * Сколько ходов шага подряд кончились ошибкой маршрута — по журналу (строки `turn-route-failed`
 * после последней границы шага). Нужен новому ядру после перезапуска: счёт в памяти пропал, а
 * предел `ROUTE_FAILURES_CAP` — на сбои подряд, не на сбои одного процесса ядра.
 */
export function routeFailuresOf(lines: readonly JournalLine[], stepId: string): number {
  let count = 0;
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i]!;
    if (stepOf(line) !== stepId) continue;
    if (RESET_KINDS.has(line.kind)) break;
    if (
      line.kind === 'signal' &&
      (line.data as { signal?: string }).signal === TURN_ROUTE_FAILED_SIGNAL
    )
      count += 1;
  }
  return count;
}
