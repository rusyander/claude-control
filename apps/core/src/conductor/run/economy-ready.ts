import type { LiveTask } from '../../journal/resume.ts';
import type { RunEconomy } from './run.types.ts';

/** Предел ожидания готовности экономики: медленное чтение маршрута не держит задачу (F-123). */
export const ECONOMY_READY_MS = 5_000;

/**
 * Готовность экономики до первого `routingEnv` задачи (F-123): списки моделей маршрутов, начатые
 * этим же проходом суда, дочитаны. Суд слота слияния на «ещё не прочитано» закрывается отказом без
 * повтора, а проход, сам запускающий чтение, всегда видит пусто. Ожидание ограничено
 * (`RunEconomy.readyMs`); не готовая за предел или упавшая готовность задачу не останавливает —
 * суд идёт по прочитанному, как до неё. Исполнитель спрашивает её на первом круге и при каждой
 * смене набора маршрутов (F-137); остановка исполнителя обрывает ожидание (F-294).
 */
export async function economyReady(
  economy: Pick<RunEconomy, 'ready' | 'readyMs'> | undefined,
  task: LiveTask,
  note?: (event: string, data: Record<string, unknown>) => void,
  /** Остановка исполнителя: ожидание кончается сразу, без заметки (F-294). */
  stopped?: Promise<void>,
): Promise<void> {
  if (!economy?.ready) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const bound = new Promise<'late'>((resolve) => {
    timer = setTimeout(() => resolve('late'), economy.readyMs ?? ECONOMY_READY_MS);
    timer.unref?.();
  });
  try {
    const got = await Promise.race([
      economy.ready(task).then(() => 'ready' as const),
      bound,
      ...(stopped ? [stopped.then(() => 'stopped' as const)] : []),
    ]);
    if (got === 'late') note?.('economy.ready-late', { taskId: task.taskId });
  } catch (err) {
    note?.('economy.ready-failed', {
      taskId: task.taskId,
      reason: err instanceof Error ? err.message : String(err),
    });
  } finally {
    clearTimeout(timer);
  }
}
