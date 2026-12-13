import type { StepCtx } from '../../conductor/run/run.types.ts';
import { linesOf } from '../../conductor/split/index.ts';
import { allowedRoutesOf } from '../../journal/reduce/fold-view.ts';
import type { LiveTask } from '../../journal/resume.ts';
import { tierByStep } from '../economy-wiring/routing-facts.ts';

/**
 * Рука шага по суду `tier` — одно суждение «шаг понижен / отдан делегату» для всех ступеней
 * делегата (растяжка и владение в `split.ts`, статические проверки L3): правка в одном месте не
 * разводит ворота ступеней (F-198, F-211).
 */
export interface StepArm {
  lowered: boolean;
  delegated: boolean;
}

/**
 * Выбор маршрута в контексте шага, а после шага (контекст собран заново, без `routing`) — последняя
 * строка `tier` этого шага в журнале.
 */
export function armOf(task: LiveTask, s: StepCtx): StepArm {
  if (s.routing) {
    const t = s.routing.tier;
    return t.ok
      ? { lowered: t.applied === 'lowered', delegated: t.delegation?.delegated === true }
      : { lowered: false, delegated: false };
  }
  const t = tierByStep(linesOf(task)).get(s.stepId);
  return { lowered: t?.applied === 'lowered', delegated: t?.delegated === true };
}

/** Делегат возможен, только если набор держит тройку с ролью механики или реализации (P195). */
export function mayBeDelegated(task: LiveTask): boolean {
  return allowedRoutesOf(task.state).some((r) =>
    (r.roles ?? []).some((role) => role === 'mechanical' || role === 'implement'),
  );
}
