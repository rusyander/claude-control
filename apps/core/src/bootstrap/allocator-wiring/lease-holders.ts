import { journalSignals, routeLeases } from '../../conductor/services.ts';
import type { TaskRegistry } from '../../conductor/tasks.ts';
import type { LiveTask } from '../../journal/resume.ts';

/**
 * Держатели слота маршрута между сеансами. Место сеанса живёт от выдачи до конца сеанса, а слот
 * своей модели (ресурс `model-slot` аренды) — до конца задачи: следующий шаг той же задачи берёт
 * аренду из журнала, модель не перезагружается. Задача между шагами держит слот без места; место,
 * выданное другой задаче, вставало в ожидание слота (`takeSlot`) и держало место, которого ждал
 * следующий шаг держателя слота, — взаимная блокировка (прогон P11 15.11: родитель XL и его дети).
 * Распределитель поэтому не выдаёт место маршрута, чей слот держат другие задачи этого ядра.
 *
 * Видны только задачи этого ядра (реестр). Чужое ядро слот с этим не делит: очередь слотов своя у
 * процесса (`context.ts`), рабочая папка своей модели — своя у дома (`core-routes.ts`).
 */
export interface LeaseHolders {
  /** Живые задачи, кроме `except`, чья аренда `routeId` держит слот (`live` или `released`). */
  holdersOf(routeId: string, except: string): string[];
  /** Отпечаток всех держателей: сменился — ждущие места будятся. */
  fingerprint(): string;
}

const HOLDING = new Set(['live', 'released']);

/** Есть ли у задачи вообще неотпущенный слот — дешёвый отсев до чтения журнала. */
function holdsSlot(task: LiveTask): boolean {
  return Object.values(task.state.resources).some(
    (r) => r.kind === 'model-slot' && HOLDING.has(r.status),
  );
}

export function leaseHolders(registry: () => TaskRegistry | undefined): LeaseHolders {
  /** Маршруты задачи со слотом в руках — по `seq` свёртки: журнал читается раз на строку. */
  const memo = new Map<string, { seq: number; routes: string[] }>();

  const routesOf = (task: LiveTask): string[] => {
    if (!holdsSlot(task)) return [];
    const seen = memo.get(task.taskId);
    if (seen && seen.seq === task.state.seq) return seen.routes;
    const res = task.state.resources;
    const routes = routeLeases(journalSignals(task))
      .filter((l) =>
        l.rids.some((rid) => res[rid]?.kind === 'model-slot' && HOLDING.has(res[rid].status)),
      )
      .map((l) => l.routeId);
    memo.set(task.taskId, { seq: task.state.seq, routes });
    return routes;
  };

  const all = (): { taskId: string; routes: string[] }[] => {
    const tasks = registry()?.liveTasks() ?? [];
    const live = new Set(tasks.map((t) => t.taskId));
    for (const id of memo.keys()) if (!live.has(id)) memo.delete(id);
    return tasks.map((t) => ({ taskId: t.taskId, routes: routesOf(t) }));
  };

  return {
    holdersOf: (routeId, except) =>
      all()
        .filter((h) => h.taskId !== except && h.routes.includes(routeId))
        .map((h) => h.taskId),
    fingerprint: () =>
      all()
        .filter((h) => h.routes.length > 0)
        .map((h) => `${h.taskId}:${[...new Set(h.routes)].sort().join(',')}`)
        .sort()
        .join(';'),
  };
}
