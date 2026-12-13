import { describe, expect, it } from 'vitest';
import type { JournalKind, JournalLine } from '@agentdeck/contracts/core/journal';
import type { Scenario } from '@agentdeck/contracts/core/scenario';
import { initialState, reduce } from '../../journal/reduce/reduce.ts';
import type { TaskFoldState } from '../../journal/reduce/reduce.types.ts';
import { newId } from '../../lib/ids/uuidv7.ts';
import { presetStep } from '../scenario/presets.ts';
import { withHandOffs } from './hand-off.ts';
import { decideNext } from './next.ts';
import { unitFailed } from './unit-end.ts';

/**
 * Конец единицы глазами причины задачи (`unitFailed`) и дорога прерванного круга (F-47, F-48):
 * закрытая передача куска провала единицы не даёт; круг, закрытый `reenter-step` и не
 * продолженный (процесс снят между `failStep` и `startStep`), ядро заканчивает, а не закрывает
 * единицу.
 */

const TASK = newId();
const WORK = presetStep('work', 'work', 'Работа', []);
const SCENARIO: Scenario = { id: 's', version: 1, title: 't', steps: [WORK] };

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
    stepKind: 'work',
    stepDefId: defId,
    round,
    scenario: created.scenario,
    budgetMs: 0,
  });
  for (const [event, from, to] of EVENTS[end]) add('step.transition', { stepId, event, from, to });
  add('step.ended', { stepId, outcome: end, basis: 'core', reason });
  return stepId;
}

function unitOf(add: Add, unitId: string): void {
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
}

describe('unitFailed: a settled hand-off child is not the end of the unit (F-47)', () => {
  it('the parent did the piece itself and is the last step: the failed child of a closed hand-off is no failure of the unit', () => {
    const u = newId();
    const h = newId();
    const state = fold((add) => {
      unitOf(add, u);
      // Родитель идёт, пока дочерний шаг стартует и падает; сдаётся позже — как в журнале P228.
      const parent = newId();
      add('step.started', {
        stepId: parent,
        unitId: u,
        stepKind: 'work',
        stepDefId: 'work',
        round: 0,
        scenario: created.scenario,
        budgetMs: 0,
      });
      add('step.transition', { stepId: parent, event: 'start', from: 'queued', to: 'running' });
      add('handoff.requested', {
        handOffId: h,
        parentStepId: parent,
        unitId: u,
        defId: 'hand-off-1',
        what: 'set a',
        paths: ['src/a.ts'],
        check: 'unit-tests',
      });
      const child = attempt(add, u, 'hand-off-1', 0, 'failed', 'red: unit check red');
      add('handoff.settled', {
        handOffId: h,
        outcome: 'failed',
        childStepId: child,
        reason: 'red: unit check red',
      });
      for (const [event, from, to] of EVENTS.done.slice(1))
        add('step.transition', { stepId: parent, event, from, to });
      add('step.ended', { stepId: parent, outcome: 'done', basis: 'core', reason: 'done' });
    });
    expect(unitFailed(state, u)).toBeNull();
    expect(
      decideNext({ state, scenario: withHandOffs(SCENARIO, state), workNowMs: 0, live: {} }).action,
    ).toMatchObject({ kind: 'end-unit', event: 'close', reason: 'all steps satisfied' });
  });
});

describe('unitFailed: a parent failed after a closed hand-off fails the unit (F-24)', () => {
  for (const child of ['done', 'failed'] as const)
    it(`child ${child}: the parent's own red end is the end of the unit and of the task`, () => {
      const u = newId();
      const h = newId();
      const state = fold((add) => {
        unitOf(add, u);
        const parent = newId();
        add('step.started', {
          stepId: parent,
          unitId: u,
          stepKind: 'work',
          stepDefId: 'work',
          round: 0,
          scenario: created.scenario,
          budgetMs: 0,
        });
        add('step.transition', { stepId: parent, event: 'start', from: 'queued', to: 'running' });
        add('handoff.requested', {
          handOffId: h,
          parentStepId: parent,
          unitId: u,
          defId: 'hand-off-1',
          what: 'set a',
          paths: ['src/a.ts'],
          check: 'unit-tests',
        });
        const kid = attempt(
          add,
          u,
          'hand-off-1',
          0,
          child,
          child === 'done' ? 'done' : 'red: child',
        );
        add('handoff.settled', {
          handOffId: h,
          outcome: child,
          childStepId: kid,
          reason: child === 'done' ? 'done' : 'red: child',
        });
        for (const [event, from, to] of EVENTS.failed.slice(1))
          add('step.transition', { stepId: parent, event, from, to });
        add('step.ended', {
          stepId: parent,
          outcome: 'failed',
          basis: 'core',
          reason: 'parent red',
        });
        add('unit.transition', { unitId: u, event: 'close', from: 'running', to: 'closed' });
      });
      expect(unitFailed(state, u)).toBe('work: parent red');
      expect(
        decideNext({ state, scenario: withHandOffs(SCENARIO, state), workNowMs: 0, live: {} })
          .action,
      ).toMatchObject({ kind: 'fail-task', reason: `unit ${u}: work: parent red` });
    });
});

describe('a round closed by reenter-step and not continued (F-48)', () => {
  for (const reason of [
    'tripwire: det:x src/a.ts (superseded: red, round 0)',
    'superseded: red, round 0',
  ])
    it(`"${reason.slice(0, 20)}…" with no newer attempt → the same step starts round 1, the unit is not closed`, () => {
      const u = newId();
      const state = fold((add) => {
        unitOf(add, u);
        attempt(add, u, 'work', 0, 'failed', reason);
      });
      const action = decideNext({ state, scenario: SCENARIO, workNowMs: 0, live: {} }).action;
      expect(action).toEqual({
        kind: 'start-step',
        unitId: u,
        stepDefId: 'work',
        round: 1,
        why: 'red',
      });
      // Если круга всё же нет, провал единицы не прячется.
      expect(unitFailed(state, u)).toBe(`work: ${reason}`);
    });
});
