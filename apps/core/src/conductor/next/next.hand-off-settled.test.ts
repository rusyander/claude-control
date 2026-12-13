import { describe, expect, it } from 'vitest';
import type { JournalKind, JournalLine } from '@agentdeck/contracts/core/journal';
import type { Scenario } from '@agentdeck/contracts/core/scenario';
import { initialState, reduce } from '../../journal/reduce/reduce.ts';
import type { TaskFoldState } from '../../journal/reduce/reduce.types.ts';
import { newId } from '../../lib/ids/uuidv7.ts';
import { presetStep } from '../scenario/presets.ts';
import { withHandOffs } from './hand-off.ts';
import { decideNext } from './next.ts';

/**
 * Суд `decideNext` над закрытой передачей куска (этап 18, P228): определение `hand-off-<n>`
 * синтетическое (`withHandOffs`), его ведёт только `handOffNext`. Общий обход шагов единицы
 * (`unitNext`) его пропускает: после закрытия передачи (`cancelled` — дочерний шаг не начинался,
 * `failed` — его попытки кончились) он не стартует и не повторяет дочерний шаг, ход идёт по шагам
 * родителя. Сценарий проходит через `withHandOffs` так же, как в `run.ts` (`ctxFor`).
 */

const TASK = newId();
const WORK = presetStep('work', 'work', 'Работа', []);
const REVIEW = presetStep('review', 'review', 'Ревью', ['work']);
const SCENARIO: Scenario = { id: 's', version: 1, title: 't', steps: [WORK, REVIEW] };

type Add = (kind: JournalKind, data: unknown, x?: object) => void;

function fold(build: (add: Add) => void): TaskFoldState {
  let state: TaskFoldState = initialState(TASK);
  let seq = 0;
  const add: Add = (kind, data, x = {}) => {
    seq += 1;
    const line = { v: 1, seq, at: seq, mono: seq * 1000, bootId: TASK, taskId: TASK, kind };
    state = reduce(state, { ...line, actor: 'core', data, ...x } as JournalLine);
  };
  build(add);
  return state;
}

const created = {
  title: 't',
  repos: [],
  build: 'b',
  scenario: { id: 'feature', version: 1 },
  profilePins: [],
  modelCeiling: null,
  userLayerHash: null,
  envPin: '',
  requirementsSource: 'text',
  allowedRoutes: [],
  routesSourceLevel: 2,
  origin: null,
  launchPolicy: 'auto',
  ciWait: false,
};

type End = 'done' | 'failed';
const EVENTS: Record<End, [string, string, string][]> = {
  done: [
    ['start', 'queued', 'running'],
    ['check', 'running', 'checking'],
    ['checked-green', 'checking', 'done'],
  ],
  failed: [
    ['start', 'queued', 'running'],
    ['fail', 'running', 'failed'],
  ],
};

/** Попытка шага от `step.started` до `step.ended` по машине шага. */
function attempt(
  add: Add,
  unitId: string,
  defId: string,
  round: number,
  end: End,
  reason: string = end,
): string {
  const stepId = newId();
  add('step.started', {
    stepId,
    unitId,
    stepKind: defId,
    stepDefId: defId,
    round,
    scenario: created.scenario,
    budgetMs: 0,
  });
  for (const [event, from, to] of EVENTS[end]) add('step.transition', { stepId, event, from, to });
  add('step.ended', { stepId, outcome: end, basis: 'core', reason });
  return stepId;
}

/** Единица в работе, шаг `work` сдан, передача куска запрошена его сессией (id определения — `hand-off-1`). */
function withRequestedHandOff(add: Add, unitId: string, handOffId: string): string {
  add('task.created', created);
  add('task.transition', { taskId: TASK, event: 'launch', from: 'draft', to: 'running' });
  add('unit.created', {
    unitId,
    name: 'u',
    repoKey: 'r1',
    branch: 'b',
    ownedPaths: [],
    after: [],
    contract: false,
    splitId: null,
  });
  add('unit.transition', { unitId, event: 'start', from: 'planned', to: 'running' });
  const parent = attempt(add, unitId, 'work', 0, 'done');
  add('handoff.requested', {
    handOffId,
    parentStepId: parent,
    unitId,
    defId: 'hand-off-1',
    what: 'set a',
    paths: ['src/a.ts'],
    check: 'unit-tests',
  });
  return parent;
}

/** Как `run.ts ctxFor`: сценарий задачи с определениями передач из свёртки. */
const decide = (state: TaskFoldState) =>
  decideNext({ state, scenario: withHandOffs(SCENARIO, state), workNowMs: 0, live: {} }).action;

describe('decideNext after a hand-off is settled (P228)', () => {
  it('settled cancelled with no child step: the next step is the parent following one, never the hand-off def', () => {
    const u = newId();
    const h = newId();
    const state = fold((add) => {
      withRequestedHandOff(add, u, h);
      add('handoff.settled', {
        handOffId: h,
        outcome: 'cancelled',
        childStepId: null,
        reason: 'parent step ended before the hand-off started',
      });
    });
    expect(withHandOffs(SCENARIO, state).steps.map((d) => d.id)).toEqual([
      'work',
      'review',
      'hand-off-1',
    ]);
    expect(decide(state)).toEqual({
      kind: 'start-step',
      unitId: u,
      stepDefId: 'review',
      round: 0,
      why: 'first',
    });
  });

  it('settled cancelled with every parent step satisfied: the unit ends, the hand-off def is not started', () => {
    const u = newId();
    const h = newId();
    const state = fold((add) => {
      withRequestedHandOff(add, u, h);
      add('handoff.settled', {
        handOffId: h,
        outcome: 'cancelled',
        childStepId: null,
        reason: 'parent step ended before the hand-off started',
      });
      attempt(add, u, 'review', 0, 'done');
    });
    const action = decide(state);
    expect(action).not.toMatchObject({ kind: 'start-step', stepDefId: 'hand-off-1' });
    expect(action).toMatchObject({ kind: 'end-unit', unitId: u, event: 'close' });
    expect(action).toMatchObject({ reason: expect.not.stringContaining('hand-off-1') });
  });

  it('settled failed after a hard failure of the child: the unit does not end as failed on the hand-off def', () => {
    const u = newId();
    const h = newId();
    const state = fold((add) => {
      withRequestedHandOff(add, u, h);
      const child = attempt(add, u, 'hand-off-1', 0, 'failed', 'budget: out of time');
      add('handoff.settled', {
        handOffId: h,
        outcome: 'failed',
        childStepId: child,
        reason: 'budget: out of time',
      });
      attempt(add, u, 'review', 0, 'done');
    });
    const action = decide(state);
    expect(action).toMatchObject({ kind: 'end-unit', unitId: u, event: 'close' });
    expect(action).toMatchObject({ reason: expect.not.stringContaining('hand-off-1') });
  });

  it('F-251 settled done after the child step was done: the unit ends on the parent steps, the hand-off def is not started again', () => {
    const u = newId();
    const h = newId();
    const state = fold((add) => {
      withRequestedHandOff(add, u, h);
      const child = attempt(add, u, 'hand-off-1', 0, 'done');
      add('handoff.settled', {
        handOffId: h,
        outcome: 'done',
        childStepId: child,
        reason: 'child step done',
      });
      attempt(add, u, 'review', 0, 'done');
    });
    const action = decide(state);
    expect(action).not.toMatchObject({ kind: 'start-step', stepDefId: 'hand-off-1' });
    expect(action).toMatchObject({ kind: 'end-unit', unitId: u });
    expect(action).toMatchObject({ reason: expect.not.stringContaining('hand-off-1') });
  });

  it('settled failed after no outcome twice: the child def is not retried', () => {
    const u = newId();
    const h = newId();
    const state = fold((add) => {
      withRequestedHandOff(add, u, h);
      attempt(add, u, 'hand-off-1', 0, 'failed', 'no-outcome: silent');
      const last = attempt(add, u, 'hand-off-1', 1, 'failed', 'no-outcome: silent');
      add('handoff.settled', {
        handOffId: h,
        outcome: 'failed',
        childStepId: last,
        reason: 'no-outcome: silent',
      });
      attempt(add, u, 'review', 0, 'done');
    });
    // Без пропуска определения передачи обход шагов задал бы человеку вопрос точки 6 о его кругах.
    const action = decide(state);
    expect(action.kind).not.toBe('raise');
    expect(action).not.toMatchObject({ kind: 'start-step', stepDefId: 'hand-off-1' });
    expect(action).toMatchObject({ kind: 'end-unit', unitId: u, event: 'close' });
  });

  it('settled failed after one no-outcome attempt: no extra child round is started', () => {
    const u = newId();
    const h = newId();
    const state = fold((add) => {
      withRequestedHandOff(add, u, h);
      const child = attempt(add, u, 'hand-off-1', 0, 'failed', 'no-outcome: silent');
      add('handoff.settled', {
        handOffId: h,
        outcome: 'failed',
        childStepId: child,
        reason: 'no-outcome: silent',
      });
      attempt(add, u, 'review', 0, 'done');
    });
    expect(decide(state)).not.toMatchObject({ kind: 'start-step', stepDefId: 'hand-off-1' });
  });
});

/** Единица закрыта (`close`) раньше, чем передача получила исход. */
function closeUnit(add: Add, unitId: string): void {
  add('unit.transition', { unitId, event: 'close', from: 'running', to: 'closed' });
}

describe('decideNext over a closed unit that still holds an open hand-off (F-151)', () => {
  it('closes the open hand-off cancelled, with no child step to name', () => {
    const u = newId();
    const h = newId();
    const state = fold((add) => {
      withRequestedHandOff(add, u, h);
      closeUnit(add, u);
    });
    // Без хода закрытая единица молча выпадала из обхода: передача оставалась без исхода навсегда.
    expect(decide(state)).toEqual({
      kind: 'settle-hand-off',
      handOffId: h,
      outcome: 'cancelled',
      childStepId: null,
      reason: `unit ${u} is closed: closed before the hand-off settled`,
    });
  });

  it('names the latest child attempt of the hand-off def as the step it closes', () => {
    const u = newId();
    const h = newId();
    let last = '';
    const state = fold((add) => {
      withRequestedHandOff(add, u, h);
      attempt(add, u, 'hand-off-1', 0, 'failed', 'no-outcome: silent');
      last = attempt(add, u, 'hand-off-1', 1, 'failed', 'no-outcome: silent');
      closeUnit(add, u);
    });
    expect(decide(state)).toMatchObject({
      kind: 'settle-hand-off',
      handOffId: h,
      outcome: 'cancelled',
      childStepId: last,
    });
  });

  it('a hand-off that already has its outcome gives the closed unit no move', () => {
    const u = newId();
    const h = newId();
    const state = fold((add) => {
      withRequestedHandOff(add, u, h);
      add('handoff.settled', {
        handOffId: h,
        outcome: 'cancelled',
        childStepId: null,
        reason: 'parent step ended before the hand-off started',
      });
      closeUnit(add, u);
    });
    expect(decide(state).kind).not.toBe('settle-hand-off');
  });

  it.each([
    ['done', ['ready', 'published', 'no-threads']],
    ['conditional', ['ready', 'published', 'waived']],
  ])(
    'F-276 a unit that left the working states as %s closes its open hand-off cancelled too',
    (_to, events) => {
      const u = newId();
      const h = newId();
      const state = fold((add) => {
        withRequestedHandOff(add, u, h);
        const path = {
          ready: ['running', 'ready-to-publish'],
          published: ['ready-to-publish', 'published'],
          'no-threads': ['published', 'done'],
          waived: ['published', 'conditional'],
        } as const;
        for (const event of events) {
          const [from, to] = path[event as keyof typeof path];
          add('unit.transition', { unitId: u, event, from, to });
        }
      });
      expect(decide(state)).toMatchObject({
        kind: 'settle-hand-off',
        handOffId: h,
        outcome: 'cancelled',
        reason: expect.stringContaining('closed before the hand-off settled'),
      });
    },
  );

  it('F-276 two open hand-offs of a closed unit settle one per pass, the earlier first', () => {
    const u = newId();
    const h1 = newId();
    const h2 = newId();
    const state = fold((add) => {
      const parent = withRequestedHandOff(add, u, h1);
      add('handoff.requested', {
        handOffId: h2,
        parentStepId: parent,
        unitId: u,
        defId: 'hand-off-2',
        what: 'set b',
        paths: ['src/b.ts'],
        check: 'unit-tests',
      });
      closeUnit(add, u);
    });
    expect(decide(state)).toMatchObject({ kind: 'settle-hand-off', handOffId: h1 });
    const afterFirst = fold((add) => {
      const parent = withRequestedHandOff(add, u, h1);
      add('handoff.requested', {
        handOffId: h2,
        parentStepId: parent,
        unitId: u,
        defId: 'hand-off-2',
        what: 'set b',
        paths: ['src/b.ts'],
        check: 'unit-tests',
      });
      closeUnit(add, u);
      add('handoff.settled', {
        handOffId: h1,
        outcome: 'cancelled',
        childStepId: null,
        reason: 'closed before the hand-off settled',
      });
    });
    expect(decide(afterFirst)).toMatchObject({ kind: 'settle-hand-off', handOffId: h2 });
  });
});

describe('F-70 a hand-off child whose round was closed by a stretch or a switch starts a new round', () => {
  it.each(['tripwire: det:x src/a.ts (superseded: red, round 0)', 'superseded: red, round 0'])(
    'child failed with %s → start-step round 1, not settle-hand-off failed',
    (reason) => {
      const u = newId();
      const h = newId();
      const state = fold((add) => {
        withRequestedHandOff(add, u, h);
        attempt(add, u, 'hand-off-1', 0, 'failed', reason);
      });
      expect(decide(state)).toEqual({
        kind: 'start-step',
        unitId: u,
        stepDefId: 'hand-off-1',
        round: 1,
        why: 'red',
      });
    },
  );

  it('a hard failure of the child still closes the hand-off failed', () => {
    const u = newId();
    const h = newId();
    const state = fold((add) => {
      withRequestedHandOff(add, u, h);
      attempt(add, u, 'hand-off-1', 0, 'failed', 'budget: out of time');
    });
    expect(decide(state)).toMatchObject({
      kind: 'settle-hand-off',
      handOffId: h,
      outcome: 'failed',
    });
  });
});
