import type { StepDef } from '@agentdeck/contracts/core/scenario';
import { defaultProviderOf, grants } from '../../economy/route-grants.ts';
import { candidatesOf, overrideFor } from '../../economy/tier.ts';
import { allowedRoutesOf } from '../../journal/reduce/fold-view.ts';
import type { TaskFoldState } from '../../journal/reduce/reduce.types.ts';
import { contourNarrow } from '../../policy/resolve/resolve.ts';
import type { AllowedRoute, ContourPolicy } from '../../policy/resolve/resolve.types.ts';
import { fusionSkipOf } from '../fusion/skip.ts';
import { integrationSkipOf } from '../gates/integrated.ts';
import { intakeAnswerOf } from '../intake/questions.ts';
import type { CrossFloor, NextAction } from './next.types.ts';

/**
 * Форма задачи ведущего (этап 11, W2-6, W2-8, D22) — правила судьи `next` для шага, который ещё не
 * шёл: карточка приёма принята до шага разбора — разбор пропускается; шаг с `onlyFor` вне класса
 * задачи — пропускается (причина называет класс); класс не решён — шаг идёт. Пока открыт вопрос
 * карточки или класса — оценка ждёт; «остановить» на вопросе карточки без карточки кончает задачу.
 * Пропуск — существующее действие `skip-step`; ревью и правки форма не трогает (S оставляет ревью).
 */

const LEAD_DEDUPES = ['intake:', 'classify:'] as const;

/**
 * Начало причины пропуска второго ревью без другого переходника (P185): по нему итоговый отчёт
 * называет, что изменение смотрел один ревьюер (`conductor/report/report.ts`).
 */
export const CROSS_SKIP = 'cross-review';

/**
 * Пропуск шага, которого ещё не было: причина или `null` — шаг идёт. `unitId` — единица шага
 * (второе ревью ищет первого ревьюера в ней); нет — по всей задаче.
 */
export function leadSkipOf(
  state: TaskFoldState,
  def: StepDef,
  unitId?: string,
  /** Активный контур: второе ревью ищет другой CLI в наборе после него. */
  contour?: ContourPolicy,
  /** Пол класса второго ревью (этап 18, P196); нет — без пола. */
  crossFloor?: CrossFloor,
): string | null {
  const card = state.lead?.card;
  if (def.kind === 'intake' && card)
    return card.by === 'auto'
      ? 'intake card accepted automatically: structured acceptance, no forks'
      : 'intake card confirmed by the human';
  const cls = state.lead?.taskClass?.class;
  if (def.onlyFor && cls !== undefined && !def.onlyFor.includes(cls))
    return `task class ${cls}: step ${def.id} runs only for ${def.onlyFor.join(', ')}`;
  return (
    trackerStatusSkipOf(state, def) ??
    profileSkipOf(state, def) ??
    crossSkipOf(state, def, unitId ?? null, contour, crossFloor)
  );
}

/** Шаг модели «Статус в трекере» замороженных версий `tracker-ticket` (@1–@3). */
export const TRACKER_STATUS_STEP = 'tracker-status';

/**
 * Шаг модели «Статус в трекере» (`tracker-ticket` @1–@3) не идёт: у модели нет ни инструмента
 * трекера, ни ключа тикета, а запись в трекер — действие ядра через outbox, комментарий со ссылкой
 * на MR при его открытии (D18, точка 9). Настоящие прогоны этапа 13: шаг поднимал два блокирующих
 * вопроса «нет доступа» на задачу. Только пресет `tracker-ticket` — шаг с тем же id в своём
 * сценарии человека идёт, как написан. @4 шага не несёт (`scenario/presets.ts`).
 */
function trackerStatusSkipOf(state: TaskFoldState, def: StepDef): string | null {
  if (def.id !== TRACKER_STATUS_STEP || state.scenario?.ref.id !== 'tracker-ticket') return null;
  return 'tracker status is written by the core, not a model step: the comment with the merge request link at publish (point 9)';
}

/**
 * Шаг с `onlyProfile` (этап 12, второе ревью) идёт только при профиле ведения, приколотом при
 * создании задачи (`task.created.lead.profile`). Профиля нет (задача не ведущего, журнал до
 * этапа 11) — шаг пропускается: лишний проход дороже, чем его отсутствие, и человек его не просил.
 */
function profileSkipOf(state: TaskFoldState, def: StepDef): string | null {
  if (!def.onlyProfile) return null;
  const profile = state.created?.lead?.profile;
  if (profile !== undefined && def.onlyProfile.includes(profile)) return null;
  return `lead profile ${profile ?? 'none'}: step ${def.id} runs only for ${def.onlyProfile.join(', ')}`;
}

/**
 * CLI первого ревьюера (P185): переходник последней сессии последней попытки шага `crossOf` в
 * единице. `null` — тот шаг сессии не вёл (пропущен или ещё не шёл). Тот же факт берёт суд
 * `tier` как `avoidAdapter` (`bootstrap/economy-wiring/routing-facts.ts`).
 */
export function crossAdapterOf(
  state: TaskFoldState,
  unitId: string | null,
  crossOf: string,
): string | null {
  let last: [string, number] | null = null;
  for (const [id, s] of Object.entries(state.steps)) {
    if (s.stepDefId !== crossOf || (unitId !== null && s.unitId !== unitId)) continue;
    if (!last || s.startedSeq > last[1]) last = [id, s.startedSeq];
  }
  if (!last) return null;
  let adapter: string | null = null;
  for (const sess of Object.values(state.sessions))
    if (sess.stepId === last[0]) adapter = sess.adapter;
  return adapter;
}

/**
 * Второе ревью (`crossOf`) идёт только на переходнике, отличном от первого ревьюера, внутри
 * разрешённого набора шага; CLI, приколотый человеком к единице или задаче, — единственный
 * кандидат. Другого нет — шаг пропускается с причиной `cross-review: …`, отчёт её называет: лучше
 * один ревьюер, названный честно, чем тот же CLI дважды под видом двух. Этап 18 (P196): другой CLI
 * есть, но его ревьюер не достаёт класса способности автора — тоже пропуск с причиной: ревьюер
 * слабее автора — не второе ревью, а его видимость.
 */
function crossSkipOf(
  state: TaskFoldState,
  def: StepDef,
  unitId: string | null,
  contour: ContourPolicy | undefined,
  crossFloor: CrossFloor | undefined,
): string | null {
  if (!def.crossOf) return null;
  const first = crossAdapterOf(state, unitId, def.crossOf);
  if (first === null)
    return `${CROSS_SKIP}: step ${def.crossOf} ran no session, nothing to cross-check; step ${def.id} skipped, no second reviewer`;
  const pinned = overrideFor(state.overrides, 'adapter', {
    taskId: state.taskId,
    unitId,
    stepId: null,
  }).value;
  // Пол класса (P196) — и под закреплённым CLI: ревьюер ниже автора пропускает второе ревью, а не
  // роняет шаг отказом маршрута на старте (суд порта видит то же закрепление).
  const classSkip = (): string | null => {
    const below = crossFloor?.(def, unitId) ?? null;
    return below === null
      ? null
      : `${CROSS_SKIP}: ${below}; step ${def.id} skipped, the change has one reviewer`;
  };
  if (pinned === first)
    return `${CROSS_SKIP}: the human pinned adapter ${pinned}, the first reviewer's (step ${def.crossOf}); step ${def.id} skipped, the change has one reviewer`;
  // Этап 18: второе ревью берёт только тройку с ролью `cross-review` — тот же вывод ролей, что у
  // суда `tier` (`route-grants.ts`); задача до этапа 18 (D не назван) — любая другая тройка.
  const ids = { taskId: state.taskId, unitId, stepId: null };
  const d = defaultProviderOf(
    {
      overrides: state.overrides,
      ...(state.created?.defaultAdapter ? { defaultAdapter: state.created.defaultAdapter } : {}),
    },
    ids,
  ).adapter;
  // Тот же набор, что у суда `tier` шага (`route-step.ts`): разрешённое, затем контур. Иначе шаг
  // шёл бы на CLI, который контур уже снял, и падал бы вместо честного пропуска (W3-D).
  const narrowed = contourNarrow(allowedRoutesOf(state), contour, d);
  if (pinned !== null) {
    // Закрепление судит роли троек закреплённого CLI относительно него самого (`grantFilter`):
    // тройка с ограниченными ролями без `cross-review` второго ревью не ведёт, и шаг упал бы на
    // старте отказом маршрута вместо честного пропуска (F-71).
    const carries = candidatesOf({
      stepModel: def.model,
      allowed: narrowed.ok ? narrowed.set : allowedRoutesOf(state),
    }).candidates.some((r) => r.adapter === pinned && grants(r, pinned, 'cross-review'));
    return carries
      ? classSkip()
      : `${CROSS_SKIP}: the human pinned adapter ${pinned}, none of its allowed triples carries the cross-review role; step ${def.id} skipped, the change has one reviewer`;
  }
  const others = (allowed: readonly AllowedRoute[], needRole = true): boolean =>
    candidatesOf({ stepModel: def.model, allowed }).candidates.some(
      (r) => r.adapter !== first && (!needRole || grants(r, d, 'cross-review')),
    );
  if (others(narrowed.ok ? narrowed.set : [])) return classSkip();
  const why = others(allowedRoutesOf(state))
    ? `contour leaves no other CLI than ${first}, the first reviewer's (step ${def.crossOf})${narrowed.ok ? '' : `: ${narrowed.reason}`}`
    : others(allowedRoutesOf(state), false)
      ? `no allowed triple of a CLI other than ${first} (the first reviewer's, step ${def.crossOf}) carries the cross-review role`
      : `no allowed adapter other than ${first}, the first reviewer's (step ${def.crossOf})`;
  return `${CROSS_SKIP}: ${why}; step ${def.id} skipped, the change has one reviewer`;
}

function leadAsk(a: TaskFoldState['asks'][string]): boolean {
  return a.source === 'intake' || LEAD_DEDUPES.some((p) => a.dedupe?.startsWith(p) === true);
}

/** Открыт вопрос карточки или класса: форма задачи ещё не решена (ответ может её сменить). */
export function leadAskOpen(state: TaskFoldState): boolean {
  return Object.values(state.asks).some((a) => leadAsk(a) && a.state === 'open');
}

/**
 * Решение формы для шага `def` единицы `unitId`, ещё не начатого (`null` — правила формы молчат).
 */
export function leadGate(
  state: TaskFoldState,
  def: StepDef,
  unitId: string,
  contour?: ContourPolicy,
  crossFloor?: CrossFloor,
): Extract<NextAction, { kind: 'skip-step' | 'wait' | 'fail-task' }> | null {
  const asks = Object.values(state.asks).filter(leadAsk);
  if (leadAskOpen(state))
    return { kind: 'wait', reason: 'lead: the intake or class question is open' };
  const stopped = asks.find(
    (a) => a.dedupe?.startsWith('intake:') === true && intakeAnswerOf(a.answer ?? '') === 'stop',
  );
  if (stopped && !state.lead?.card)
    return { kind: 'fail-task', reason: 'intake: the human stopped the task on the intake card' };
  // Единица интеграции (W3-18b) идёт только своими шагами, прочие их пропускают.
  const role = integrationSkipOf(state, def.id, unitId);
  if (role !== null)
    return { kind: 'skip-step', unitId, stepDefId: def.id, round: 0, basis: 'core', reason: role };
  // План-кандидат слияния (P229a): класс, закрепление CLI, слот вне набора, контур — свой пропуск.
  const fusion = fusionSkipOf(state, def, contour, unitId);
  if (fusion !== null)
    return {
      kind: 'skip-step',
      unitId,
      stepDefId: def.id,
      round: 0,
      basis: 'core',
      reason: fusion,
    };
  const skip = leadSkipOf(state, def, unitId, contour, crossFloor);
  if (skip === null) return null;
  return { kind: 'skip-step', unitId, stepDefId: def.id, round: 0, basis: 'core', reason: skip };
}
