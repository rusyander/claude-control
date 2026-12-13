import type { LiveTask } from '../../journal/resume.ts';
import type { SessionRoad } from '../session-road.ts';

/** Первая пауза перед повтором неудавшегося отпуска; дальше удваивается до потолка. */
export const IDLE_RETRY_FIRST_MS = 10_000;
export const IDLE_RETRY_MAX_MS = 5 * 60_000;

/**
 * Родитель XL, ждущий детей без своих сеансов (`xlParentIdle`), отпускает аренды маршрутов
 * дорогой сессии: суд зовёт `idle` каждый круг ожидания, удачный отпуск — один раз за жизнь
 * ядра, а перезапущенное ядро снимет оставшееся живым тем же путём. Без этого место своей
 * модели (одно на машину) держалось до конца родителя, а родитель ждал детей, ждущих это место
 * (прогон P11 15.11).
 *
 * Отказ дороги или утечка (сервер не остановился, память не вернулась) названы заметкой ядра и
 * пробуются снова с паузой 10 с → 5 мин: отпуск, отмеченный сделанным до успеха, оставлял слот
 * за родителем до его конца, и дети снова ждали место (ревью P11, ⚪2). Повтор берёт только
 * неподтверждённые ресурсы (`releaseTaskLeases`), подтверждённые не трогает.
 */
export function xlIdleRelease(
  road: Pick<SessionRoad, 'releaseLeases'>,
  note: (event: string, data: Record<string, unknown>) => void,
  now: () => number = Date.now,
): (task: LiveTask) => Promise<void> {
  const done = new Set<string>();
  const busy = new Set<string>();
  const retry = new Map<string, { at: number; waitMs: number }>();
  return async (task) => {
    const id = task.taskId;
    if (done.has(id) || busy.has(id)) return;
    const due = retry.get(id);
    if (due && now() < due.at) return;
    busy.add(id);
    try {
      const got = await road.releaseLeases(task);
      if (got.leaks.length === 0) {
        done.add(id);
        retry.delete(id);
        return;
      }
      note('xl.parent-lease-leaks', { taskId: id, leaks: got.leaks });
    } catch (error) {
      note('xl.parent-lease-failed', { taskId: id, reason: String(error) });
    } finally {
      busy.delete(id);
    }
    const waitMs = due ? Math.min(due.waitMs * 2, IDLE_RETRY_MAX_MS) : IDLE_RETRY_FIRST_MS;
    retry.set(id, { at: now() + waitMs, waitMs });
  };
}
