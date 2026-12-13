/**
 * Подтверждение освобождения своей модели после конца прогона (P11): строки ВСЕГО дерева задачи и
 * ожидание после отмены зависшей задачи.
 *
 * Задача XL ведёт сессии в дочерних задачах: их аренды, загрузки и серверы лежат в их журналах.
 * Чтение одного журнала родителя не видело ни освобождения, ни покрытия маршрута у детей. А задача,
 * кончившаяся по сроку прогона, держит аренду до своего конца — без отмены 180 с ожидания уходили
 * впустую, и освобождение не доказывалось даже там, где ядро его сделало бы.
 */
import { childTasksOf, taskEnded } from './policy.mjs';

/**
 * Строки журналов задачи и её детей XL одной лентой по стенному времени строки (`at`); при равенстве —
 * журнал по порядку (родитель, затем дети по id), внутри журнала — как записано. Суд освобождения
 * (`releaseFacts`) ищет сервер загрузки «заведённый раньше» по порядку строк: склейка журналов
 * подряд ставила бы загрузку одного ребёнка раньше сервера, заведённого другим.
 */
export function taskTreeLines(coreHome, taskId, readJournal) {
  const ids = [taskId, ...childTasksOf(coreHome, taskId).sort()];
  return ids
    .flatMap((id, j) => readJournal(id).map((line, i) => ({ line, j, i })))
    .sort((a, b) => (a.line.at ?? 0) - (b.line.at ?? 0) || a.j - b.j || a.i - b.i)
    .map((x) => x.line);
}

/** Ещё не кончившиеся задачи дерева: родитель и дети XL без `task.ended` в журнале. */
export function openTreeIds(coreHome, taskId) {
  return [taskId, ...childTasksOf(coreHome, taskId).sort()].filter(
    (id) => !taskEnded(coreHome, id),
  );
}

/** Причина отмены в журнале задачи: по сроку или из-за отвергнутой правки деления — не одна на обе (F-447). */
export function cancelReasonOf(ended) {
  return ended?.end === 'handoff-refused' ? 'proof run handoff refused' : 'proof run timeout';
}

/**
 * Ждёт подтверждений освобождения. Прогон, оставивший задачу открытой (`ended.end === 'timeout'` или
 * `'handoff-refused'`, отвергнутая правка деления), сначала отменяет каждую открытую задачу дерева
 * (`openIds()`; отмена родителя детей XL не отменяет, а у каждого свои аренды) — иначе аренда живёт
 * до конца задачи, а конца нет. `cancel(id, reason)` получает причину по способу конца прогона
 * (`cancelReasonOf`). Итог — последние строки и судьба отмен (`null` — не понадобились, иначе
 * `<id>: sent | failed: …`); ожидание идёт и после неудачной отмены.
 */
export async function awaitRelease({
  ended,
  openIds,
  cancel,
  read,
  releaseFacts,
  deadlineMs,
  now = Date.now,
  wait,
}) {
  let cancelled = null;
  // Прогон, не дошедший до конца задачи (срок или отвергнутая правка деления, F-95), оставляет её
  // открытой — аренды живут до конца задачи, поэтому отменяются обе причины.
  if (ended?.end === 'timeout' || ended?.end === 'handoff-refused') {
    cancelled = [];
    const reason = cancelReasonOf(ended);
    for (const id of openIds())
      cancelled.push(
        await Promise.resolve()
          .then(() => cancel(id, reason))
          .then(
            () => `${id}: sent`,
            (error) => `${id}: failed: ${error?.message ?? error}`,
          ),
      );
  }
  const deadline = now() + deadlineMs;
  let lines;
  for (;;) {
    lines = read();
    const r = releaseFacts(lines);
    if ((r.servers.length > 0 && r.open.length === 0) || now() > deadline) break;
    await wait(1000);
  }
  return { lines, cancelled };
}
