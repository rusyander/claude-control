import type { StepDef } from '@agentdeck/contracts/core/scenario';
import { overrideFor } from '../../economy/tier-override.ts';
import type { TaskFoldState } from '../../journal/reduce/reduce.types.ts';
import type { ContourPolicy } from '../../policy/resolve/resolve.types.ts';
import { taskDefaultAdapterOf } from '../scenario/judged-set.ts';
import { FUSION_CLASSES, fusionPinned, fusionSlotOf } from './derive.ts';
import { plannerLabel, plannerOfSlot, slotRouteOf } from './pool.ts';

/** Начало причины пропуска слота: по нему отчёт и лента узнают пропуск кандидата. */
export const FUSION_SKIP = 'fusion';

/**
 * Пропуск слота кандидата (P229a), которого ещё не было; `null` — слот идёт. Строже `onlyFor`:
 * класс не решён — тоже пропуск (лишний сеанс плана на задаче, которая может оказаться M, дороже
 * его пользы). Закреплённый человеком CLI — пропуск: человек назвал его для всего. Тройку слота
 * снял контур — пропуск с причиной контура, а не провал шага на старте.
 */
export function fusionSkipOf(
  state: TaskFoldState,
  def: StepDef,
  contour: ContourPolicy | undefined,
  unitId: string | null = null,
): string | null {
  const slot = fusionSlotOf(def.id);
  if (slot === null) return null;
  const skip = (why: string): string =>
    `${FUSION_SKIP}: ${why}; candidate plan ${slot} skipped, the plan runs on the default provider`;
  if (!fusionPinned(state)) return skip('the task was not created with plan fusion');
  // Кандидаты — только до первой точки деления задачи: у куска деления план уже назван судьёй, и
  // его шаг плана не судья (`fusionJudgementOf`, `fusionRefOf` — тот же признак `splitId`).
  if (unitId !== null && (state.units[unitId]?.splitId ?? null) !== null)
    return skip(
      `unit ${unitId} is a piece of the split: candidate plans run only in the task's first unit, before the plan split`,
    );
  const cls = state.lead?.taskClass?.class;
  if (cls === undefined)
    return skip(
      `task class not decided: candidate plans run only for ${FUSION_CLASSES.join(', ')}`,
    );
  if (!FUSION_CLASSES.includes(cls))
    return skip(`task class ${cls}: candidate plans run only for ${FUSION_CLASSES.join(', ')}`);
  const planner = plannerOfSlot(state, slot);
  if (!planner) return skip(`no planner for slot ${slot} in the task's allowed set`);
  const pinned = overrideFor(state.overrides, 'adapter', {
    taskId: state.taskId,
    unitId,
    stepId: null,
  }).value;
  if (pinned !== null) return skip(`the human pinned adapter ${pinned}`);
  const route = slotRouteOf(planner, contour, taskDefaultAdapterOf(state));
  if (!route.ok) return skip(`planner ${plannerLabel(planner.route)}: ${route.reason}`);
  return null;
}
