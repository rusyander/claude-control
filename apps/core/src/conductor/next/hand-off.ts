import type { Scenario, StepDef } from '@agentdeck/contracts/core/scenario';
import type { HandOffFold, TaskFoldState } from '../../journal/reduce/reduce.types.ts';
import { endCode, noOutcomeCount } from './attempts.ts';
import { END_REASON, type NextAction, type UnitView } from './next.types.ts';

/**
 * Передача куска из сессии (этап 18, P228, развилка A4): шаг, вызвавший `hand_off`, получает
 * дочерний шаг ТОЙ ЖЕ единицы. Его определение — не строка сценария, а производное от
 * определения шага-родителя (`hand-off-<n>`): вид, знания, проверки и пределы — родителя, текст —
 * кусок передачи, ворота — зелёная проверка, названная в вызове. Сценарий задачи для дирижёра —
 * сценарий + эти определения (`withHandOffs`), поэтому старт, маршрут (суд делегата и `tier`),
 * крючки после шага (ступени L1–L5) и повтор на D идут тем же путём, что у любого шага.
 *
 * Обход шагов сценария единицы (`unitNext`) определения передач не видит: их ведёт только
 * `handOffNext` — старт, пока передача открыта, и закрытие (`settle-hand-off`) по исходу
 * последней попытки дочернего шага.
 */

export const HAND_OFF_DEF_PREFIX = 'hand-off-';
const TERMINAL = new Set(['done', 'failed', 'skipped']);
/** Коды причины круга, который закрыл `reenter-step` (`perform.ts`) и за которым идёт новый круг. */
export const INTERRUPTED_ROUND: ReadonlySet<string> = new Set([
  END_REASON.superseded,
  END_REASON.tripwire,
]);
const DIGITS = '0123456789';

/** `hand-off-<n>`, n — от 1 до 99999 без ведущего нуля; разбор по символам — в модуле решений нет regex (P32). */
export function isHandOffDefId(id: string): boolean {
  if (!id.startsWith(HAND_OFF_DEF_PREFIX)) return false;
  const n = id.slice(HAND_OFF_DEF_PREFIX.length);
  if (n.length < 1 || n.length > 5 || n[0] === '0') return false;
  for (const ch of n) if (!DIGITS.includes(ch)) return false;
  return true;
}

/** Id определения следующей передачи задачи: по порядку передач, с единицы. */
export function nextHandOffDefId(state: TaskFoldState): string {
  return `${HAND_OFF_DEF_PREFIX}${Object.keys(state.handOffs ?? {}).length + 1}`;
}

/** Передача, которую ведёт определение `defId`; `null` — определение не передачи. */
export function handOffOfDef(
  state: TaskFoldState,
  defId: string,
): { handOffId: string; fold: HandOffFold } | null {
  if (!isHandOffDefId(defId)) return null;
  for (const [handOffId, fold] of Object.entries(state.handOffs ?? {}))
    if (fold.defId === defId) return { handOffId, fold };
  return null;
}

/** Передачи шага-родителя по порядку запроса. */
export function handOffsOfStep(
  state: TaskFoldState,
  stepId: string,
): { handOffId: string; fold: HandOffFold }[] {
  return Object.entries(state.handOffs ?? {})
    .filter(([, f]) => f.parentStepId === stepId)
    .sort((a, b) => a[1].seq - b[1].seq)
    .map(([handOffId, fold]) => ({ handOffId, fold }));
}

/** Текст шага передачи: его читает сессия дочернего шага в брифе (`knowledge.text`). */
export function handOffBrief(handOffId: string, fold: HandOffFold): string {
  return [
    `Hand-off ${handOffId} from step ${fold.parentStepId} of this unit: ${fold.what}`,
    `Touch only these paths: ${fold.paths.join(', ')}.`,
    `Done when check ${fold.check} is green on your edit; then call step_done.`,
  ].join('\n');
}

function handOffDef(parent: StepDef, handOffId: string, fold: HandOffFold): StepDef {
  return {
    id: fold.defId,
    kind: parent.kind,
    title: `Hand-off: ${fold.what}`.slice(0, 200),
    after: [],
    knowledge: { ...parent.knowledge, text: handOffBrief(handOffId, fold) },
    model: parent.model,
    checks: parent.checks,
    roundCap: parent.roundCap,
    budget: parent.budget,
    overBudget: parent.overBudget,
    userLayer: parent.userLayer,
    gate: [{ kind: 'check-green', checkId: fold.check }],
  };
}

/**
 * Сценарий задачи с определениями её передач. Родитель вне сценария (правка сценария посреди
 * задачи) — определения нет: дочерний шаг остановится как неизвестный, передача закроется провалом.
 */
export function withHandOffs(scenario: Scenario, state: TaskFoldState): Scenario {
  const handOffs = Object.entries(state.handOffs ?? {});
  if (handOffs.length === 0) return scenario;
  const extra: StepDef[] = [];
  for (const [handOffId, fold] of handOffs) {
    const parentDefId = state.steps[fold.parentStepId]?.stepDefId;
    const parent = scenario.steps.find((d) => d.id === parentDefId);
    if (parent && !scenario.steps.some((d) => d.id === fold.defId))
      extra.push(handOffDef(parent, handOffId, fold));
  }
  return extra.length === 0 ? scenario : { ...scenario, steps: [...scenario.steps, ...extra] };
}

/**
 * Единица ушла из рабочих состояний (`done`, `conditional`, `closed`; состояния «провалена» у единицы
 * нет), а её передача не закрыта: исхода у неё не будет, поэтому она закрывается `cancelled` —
 * журнал не остаётся с передачей без исхода (F-151).
 */
export function settledUnitHandOff(
  state: TaskFoldState,
  unitId: string,
  unitState: string,
): NextAction | null {
  const open = Object.entries(state.handOffs ?? {})
    .filter(([, f]) => f.unitId === unitId && f.settled === null)
    .sort((a, b) => a[1].seq - b[1].seq)[0];
  if (!open) return null;
  const last = Object.entries(state.steps)
    .filter(([, s]) => s.unitId === unitId && s.stepDefId === open[1].defId)
    .sort((a, b) => a[1].startedSeq - b[1].startedSeq)
    .at(-1);
  return {
    kind: 'settle-hand-off',
    handOffId: open[0],
    outcome: 'cancelled',
    childStepId: last?.[0] ?? null,
    reason: `unit ${unitId} is ${unitState}: closed before the hand-off settled`,
  };
}

/**
 * Ход передач единицы: открытая без дочернего шага — старт (пока родитель в работе; родитель
 * кончился или заявил `blocked` раньше — закрытие `cancelled`); последняя попытка кончилась — закрытие её исходом.
 * Идущий дочерний шаг ведёт `activeAction`: он новее родителя и потому активная попытка единицы.
 */
export function handOffNext(
  state: TaskFoldState,
  scenario: Scenario,
  view: UnitView,
): NextAction | null {
  const open = Object.entries(state.handOffs ?? {})
    .filter(([, f]) => f.unitId === view.unitId && f.settled === null)
    .sort((a, b) => a[1].seq - b[1].seq);
  for (const [handOffId, fold] of open) {
    const last = view.byDef.get(fold.defId)?.at(-1);
    if (!last) {
      const parent = state.steps[fold.parentStepId];
      const cancel = (reason: string): NextAction => ({
        kind: 'settle-hand-off',
        handOffId,
        outcome: 'cancelled',
        childStepId: null,
        reason,
      });
      if (!parent || TERMINAL.has(parent.state))
        return cancel(`parent step ${fold.parentStepId} ended before the hand-off started`);
      // Родитель заявил `blocked` — дальше идти не может: кусок, который ещё не начат, не стартует
      // со свежим бюджетом родителя и не держит суд родителя (F-136). Идущий дочерний шаг не трогаем.
      if (parent.claim?.call.outcome === 'blocked')
        return cancel(
          `parent step ${fold.parentStepId} claimed blocked before the hand-off started`,
        );
      if (!scenario.steps.some((d) => d.id === fold.defId))
        return cancel(`parent step definition ${parent.stepDefId} is not in the task scenario`);
      return {
        kind: 'start-step',
        unitId: view.unitId,
        stepDefId: fold.defId,
        round: 0,
        why: 'first',
      };
    }
    if (!TERMINAL.has(last.rec.state)) continue;
    // Круг, закрытый `reenter-step` (растяжка, смена), без нового: процесс снят между закрытием и
    // стартом (`perform.ts`). Ядро собиралось переделать шаг — передача не закрывается провалом (F-70).
    if (last.rec.state === 'failed' && INTERRUPTED_ROUND.has(endCode(last.rec)))
      return {
        kind: 'start-step',
        unitId: view.unitId,
        stepDefId: fold.defId,
        round: last.rec.round + 1,
        why: 'red',
      };
    const done = last.rec.state === 'done';
    // Без исхода (G14) — одна свежая попытка, как у шага сценария; вторая без исхода — провал.
    if (
      last.rec.state === 'failed' &&
      endCode(last.rec) === END_REASON.noOutcome &&
      noOutcomeCount(view, fold.defId) <= 1
    )
      return {
        kind: 'start-step',
        unitId: view.unitId,
        stepDefId: fold.defId,
        round: last.rec.round + 1,
        why: 'no-outcome',
      };
    return {
      kind: 'settle-hand-off',
      handOffId,
      outcome: done ? 'done' : 'failed',
      childStepId: last.stepId,
      reason: done
        ? `child step ${last.stepId} done (round ${last.rec.round})`
        : `child step ${last.stepId} ${last.rec.state}: ${last.rec.reason ?? 'no reason'}`,
    };
  }
  return null;
}
