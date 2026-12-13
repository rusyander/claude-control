import type { StopMode, StopOutcome } from '../../adapters/launcher/launcher.types.ts';

/**
 * Потолки конца сеанса (dry11 rr-l-01, 01.12.2026). Остановка вернула `lost`, ничего не сняв, а
 * конец сеанса ждал конца потока без срока: поток сессии кончается только с файлом исхода, ход
 * дирижёра стоял 12 ч, задача — в «оценке». Остановка сама по себе ограничена сроками подключения
 * и снятия дерева; эти потолки — страховка от того, чего та не предусмотрела.
 */
export interface EndBounds {
  /** Сколько ждать исхода остановки переходника. */
  stopMs: number;
  /** Сколько ждать конца потока после исхода остановки: поток читает файл исхода раз в 50 мс. */
  streamMs: number;
}

export const END_BOUNDS: EndBounds = { stopMs: 120_000, streamMs: 30_000 };

type Note = (event: string, data: Record<string, unknown>) => void;

/** Значение обещания или `undefined`, если срок вышел раньше; отказ обещания проходит как есть. */
async function within<T>(work: Promise<T>, ms: number): Promise<{ value: T } | undefined> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<undefined>((done) => {
    timer = setTimeout(() => done(undefined), ms);
  });
  try {
    return await Promise.race([work.then((value) => ({ value })), late]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Остановка и конец потока под потолками. Нет исхода остановки в срок — `lost` с непроверенной
 * остановкой (чистой она не считается); поток не кончился в срок — сессия снимается с ворот права,
 * а опрос потока остаётся до файла исхода или перезапуска ядра (у переходника нет закрытия потока).
 */
export async function stopBounded(input: {
  stop: Promise<StopOutcome>;
  done: Promise<void>;
  detach: () => void;
  bounds: EndBounds;
  note: Note;
  facts: { taskId: string; sessionId: string; mode: StopMode };
}): Promise<StopOutcome> {
  const { bounds, facts } = input;
  const stopped = await within(input.stop, bounds.stopMs);
  const stop: StopOutcome = stopped
    ? stopped.value
    : {
        how: 'lost',
        residual: [],
        unknown: `stop gave no outcome in ${bounds.stopMs} ms`,
        reason: 'session end: stop outcome late',
      };
  if (!stopped) input.note('session.end.stop-timeout', { ...facts, ms: bounds.stopMs });
  if (!(await within(input.done, bounds.streamMs))) {
    input.detach();
    input.note('session.end.stream-open', { ...facts, how: stop.how, ms: bounds.streamMs });
  }
  return stop;
}
