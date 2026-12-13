import { describe, expect, it } from 'vitest';
import type { JournalKind, JournalLine } from '@agentdeck/contracts/core/journal';
import type { Scenario } from '@agentdeck/contracts/core/scenario';
import { presetStep } from '../scenario/presets.ts';
import { initialState, reduce } from '../../journal/reduce/reduce.ts';
import { newId } from '../../lib/ids/uuidv7.ts';
import { decideNext } from './next.ts';
import type { HandOffFold, TaskFoldState } from '../../journal/reduce/reduce.types.ts';
import { reduceStage18 } from '../../journal/reduce/stage18.ts';
import { unitView } from './attempts.ts';
import {
  handOffNext,
  handOffOfDef,
  handOffsOfStep,
  isHandOffDefId,
  nextHandOffDefId,
  settledUnitHandOff,
  withHandOffs,
} from './hand-off.ts';

/**
 * Передача куска (этап 18, P228): определение дочернего шага из определения родителя, ход передач
 * единицы (`handOffNext`) и свёртка двух строк журнала — чистые функции над свёрткой.
 */

const work = presetStep('work', 'work', 'Работа', []);
const review = presetStep('review', 'review', 'Ревью', ['work']);
const SCENARIO: Scenario = { id: 's', version: 1, title: 't', steps: [work, review] };

const fold = (over: Partial<HandOffFold> = {}): HandOffFold => ({
  parentStepId: 'p1',
  unitId: 'u1',
  defId: 'hand-off-1',
  what: 'set a',
  paths: ['src/a.ts'],
  check: 'unit-tests',
  seq: 5,
  settled: null,
  ...over,
});

type StepLike = { defId: string; round?: number; state: string; seq: number; reason?: string };
function stateOf(steps: Record<string, StepLike>, handOffs: Record<string, HandOffFold>) {
  const base = initialState('t');
  const recs = Object.fromEntries(
    Object.entries(steps).map(([id, s]) => [
      id,
      {
        unitId: 'u1',
        stepDefId: s.defId,
        round: s.round ?? 0,
        state: s.state,
        startedSeq: s.seq,
        ...(s.reason ? { reason: s.reason } : {}),
      },
    ]),
  );
  return { ...base, steps: recs, handOffs } as unknown as TaskFoldState;
}

const next = (state: TaskFoldState, scenario: Scenario = SCENARIO) =>
  handOffNext(state, withHandOffs(scenario, state), unitView(state, 'u1'));

describe('hand-off definitions', () => {
  it('names hand-off defs by order and recognises only that shape', () => {
    expect(isHandOffDefId('hand-off-1')).toBe(true);
    expect(isHandOffDefId('hand-off-0')).toBe(false);
    expect(isHandOffDefId('work')).toBe(false);
    expect(isHandOffDefId('hand-off-99999')).toBe(true);
    expect(isHandOffDefId('hand-off-100000')).toBe(false);
    expect(isHandOffDefId('hand-off-07')).toBe(false);
    expect(isHandOffDefId('hand-off-')).toBe(false);
    expect(isHandOffDefId('hand-off-1a')).toBe(false);
    expect(isHandOffDefId('xhand-off-1')).toBe(false);
    expect(nextHandOffDefId(stateOf({}, {}))).toBe('hand-off-1');
    expect(nextHandOffDefId(stateOf({}, { h1: fold() }))).toBe('hand-off-2');
  });

  it('derives the child def from the parent def: kind, brief text, check-green gate, no after', () => {
    const state = stateOf({ p1: { defId: 'work', state: 'running', seq: 1 } }, { h1: fold() });
    const sc = withHandOffs(SCENARIO, state);
    const def = sc.steps.find((d) => d.id === 'hand-off-1');
    expect(def).toMatchObject({
      kind: 'work',
      after: [],
      gate: [{ kind: 'check-green', checkId: 'unit-tests' }],
    });
    expect(def?.knowledge?.text).toContain('Touch only these paths: src/a.ts.');
    expect(withHandOffs(SCENARIO, stateOf({}, {}))).toBe(SCENARIO);
    expect(handOffOfDef(state, 'hand-off-1')?.handOffId).toBe('h1');
    expect(handOffOfDef(state, 'work')).toBeNull();
    expect(handOffsOfStep(state, 'p1').map((h) => h.handOffId)).toEqual(['h1']);
  });

  it('a parent outside the scenario yields no def', () => {
    const state = stateOf({ p1: { defId: 'gone', state: 'running', seq: 1 } }, { h1: fold() });
    expect(withHandOffs(SCENARIO, state).steps.map((d) => d.id)).toEqual(['work', 'review']);
  });
});

describe('handOffNext', () => {
  it('open with no child: start round 0 while the parent runs', () => {
    const state = stateOf({ p1: { defId: 'work', state: 'running', seq: 1 } }, { h1: fold() });
    expect(next(state)).toEqual({
      kind: 'start-step',
      unitId: 'u1',
      stepDefId: 'hand-off-1',
      round: 0,
      why: 'first',
    });
  });

  it('open with no child and the parent ended: settled cancelled', () => {
    const state = stateOf({ p1: { defId: 'work', state: 'done', seq: 1 } }, { h1: fold() });
    expect(next(state)).toMatchObject({
      kind: 'settle-hand-off',
      handOffId: 'h1',
      outcome: 'cancelled',
      childStepId: null,
    });
  });

  it('open with no child and the parent def gone: settled cancelled', () => {
    const state = stateOf({ p1: { defId: 'gone', state: 'running', seq: 1 } }, { h1: fold() });
    expect(next(state)).toMatchObject({ kind: 'settle-hand-off', outcome: 'cancelled' });
  });

  it('a running child is led by the active attempt, not here', () => {
    const state = stateOf(
      {
        p1: { defId: 'work', state: 'running', seq: 1 },
        c1: { defId: 'hand-off-1', state: 'running', seq: 6 },
      },
      { h1: fold() },
    );
    expect(next(state)).toBeNull();
  });

  it('a done child settles done with its step id', () => {
    const state = stateOf(
      {
        p1: { defId: 'work', state: 'running', seq: 1 },
        c1: { defId: 'hand-off-1', state: 'done', seq: 6 },
      },
      { h1: fold() },
    );
    expect(next(state)).toMatchObject({
      kind: 'settle-hand-off',
      outcome: 'done',
      childStepId: 'c1',
    });
  });

  it('no outcome once: one fresh round; twice: settled failed', () => {
    const once = stateOf(
      {
        p1: { defId: 'work', state: 'running', seq: 1 },
        c1: { defId: 'hand-off-1', state: 'failed', seq: 6, reason: 'no-outcome: silent' },
      },
      { h1: fold() },
    );
    expect(next(once)).toMatchObject({ kind: 'start-step', round: 1, why: 'no-outcome' });
    const twice = stateOf(
      {
        p1: { defId: 'work', state: 'running', seq: 1 },
        c1: { defId: 'hand-off-1', state: 'failed', seq: 6, reason: 'no-outcome: silent' },
        c2: {
          defId: 'hand-off-1',
          round: 1,
          state: 'failed',
          seq: 8,
          reason: 'no-outcome: silent',
        },
      },
      { h1: fold() },
    );
    expect(next(twice)).toMatchObject({
      kind: 'settle-hand-off',
      outcome: 'failed',
      childStepId: 'c2',
    });
  });

  it('F-245 a child that failed with another end code, or was skipped, settles failed at once with its reason', () => {
    const failed = stateOf(
      {
        p1: { defId: 'work', state: 'running', seq: 1 },
        c1: { defId: 'hand-off-1', state: 'failed', seq: 6, reason: 'blocked: needs a human' },
      },
      { h1: fold() },
    );
    expect(next(failed)).toMatchObject({
      kind: 'settle-hand-off',
      outcome: 'failed',
      childStepId: 'c1',
      reason: expect.stringContaining('blocked: needs a human'),
    });
    const skipped = stateOf(
      {
        p1: { defId: 'work', state: 'running', seq: 1 },
        c1: { defId: 'hand-off-1', state: 'skipped', seq: 6 },
      },
      { h1: fold() },
    );
    expect(next(skipped)).toMatchObject({ kind: 'settle-hand-off', outcome: 'failed' });
  });

  it('F-151 a unit that left the working states with an open hand-off settles it cancelled', () => {
    const open = stateOf(
      {
        p1: { defId: 'work', state: 'done', seq: 1 },
        c1: { defId: 'hand-off-1', state: 'running', seq: 6 },
      },
      { h1: fold() },
    );
    expect(settledUnitHandOff(open, 'u1', 'closed')).toMatchObject({
      kind: 'settle-hand-off',
      handOffId: 'h1',
      outcome: 'cancelled',
      childStepId: 'c1',
      reason: expect.stringContaining('closed before the hand-off settled'),
    });
    const settled = stateOf(
      {},
      { h1: fold({ settled: { outcome: 'done', childStepId: null, reason: 'r', seq: 9 } }) },
    );
    expect(settledUnitHandOff(settled, 'u1', 'closed')).toBeNull();
    expect(settledUnitHandOff(open, 'other', 'closed')).toBeNull();
  });

  it('a settled hand-off and a foreign unit are not led', () => {
    const settled = fold({ settled: { outcome: 'done', childStepId: 'c1', reason: 'r', seq: 9 } });
    expect(
      next(stateOf({ p1: { defId: 'work', state: 'running', seq: 1 } }, { h1: settled })),
    ).toBeNull();
    const foreign = fold({ unitId: 'u2' });
    expect(
      next(stateOf({ p1: { defId: 'work', state: 'running', seq: 1 } }, { h1: foreign })),
    ).toBeNull();
  });
});

describe('reduceStage18', () => {
  const anomalies: string[] = [];
  const anomaly = (reason: string): TaskFoldState => {
    anomalies.push(reason);
    return initialState('t');
  };
  const line = (kind: string, data: unknown, seq: number) =>
    ({ kind, data, seq, actor: 'core' }) as unknown as JournalLine;
  const req = {
    handOffId: 'h1',
    parentStepId: 'p1',
    unitId: 'u1',
    defId: 'hand-off-1',
    what: 'set a',
    paths: ['src/a.ts'],
    check: 'unit-tests',
  };
  const done = { handOffId: 'h1', outcome: 'done', childStepId: 'c1', reason: 'ok' };

  it('folds request then settle; contradictions are anomalies; other kinds pass', () => {
    const s0 = initialState('t');
    const s1 = reduceStage18(s0, line('handoff.requested', req, 3), anomaly)!;
    expect(s1.handOffs?.h1).toMatchObject({ defId: 'hand-off-1', seq: 3, settled: null });
    const s2 = reduceStage18(s1, line('handoff.settled', done, 7), anomaly)!;
    expect(s2.handOffs?.h1?.settled).toEqual({
      outcome: 'done',
      childStepId: 'c1',
      reason: 'ok',
      seq: 7,
    });
    reduceStage18(s1, line('handoff.requested', req, 4), anomaly);
    reduceStage18(s0, line('handoff.settled', done, 4), anomaly);
    reduceStage18(s2, line('handoff.settled', done, 8), anomaly);
    expect(anomalies).toEqual([
      'hand-off h1 requested twice',
      'hand-off h1 settled but never requested',
      'hand-off h1 settled twice',
    ]);
    expect(reduceStage18(s0, line('error', {}, 9), anomaly)).toBeUndefined();
  });
});

/**
 * F-136: родитель, заявивший `blocked`, не может идти дальше: передача, чей дочерний шаг ещё не
 * начался, закрывается `cancelled`, а не стартует дочерний шаг со свежим бюджетом родителя. Свёртка
 * настоящая (`reduce`), ход — настоящий `decideNext`.
 */
describe('F-136 a parent that claimed blocked closes its not-yet-started hand-off', () => {
  const TASK = newId();
  type Add = (kind: JournalKind, data: unknown, x?: object) => void;

  function foldOf(build: (add: Add) => void): TaskFoldState {
    let state: TaskFoldState = initialState(TASK);
    let seq = 0;
    const add: Add = (kind, data, x = {}) => {
      seq += 1;
      const base = { v: 1, seq, at: seq, mono: seq * 1000, bootId: TASK, taskId: TASK, kind };
      state = reduce(state, { ...base, actor: 'core', data, ...x } as JournalLine);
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

  /** Единица в работе; родитель `work` идёт, заявляет `outcome` и просит передачу `hand-off-1`. */
  function parentWith(add: Add, unitId: string, handOffId: string, outcome: 'blocked' | 'done') {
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
    const stepId = newId();
    add('step.started', {
      stepId,
      unitId,
      stepKind: 'work',
      stepDefId: 'work',
      round: 0,
      scenario: created.scenario,
      budgetMs: 0,
    });
    add('step.transition', { stepId, event: 'start', from: 'queued', to: 'running' });
    add('handoff.requested', {
      handOffId,
      parentStepId: stepId,
      unitId,
      defId: 'hand-off-1',
      what: 'set a',
      paths: ['src/a.ts'],
      check: 'unit-tests',
    });
    const sessionId = newId();
    add(
      'step.claimed',
      {
        stepId,
        sessionId,
        claim: { stepId, outcome, requirements: [], summary: 'work' },
      },
      { stepId, sessionId },
    );
    return stepId;
  }

  const decide = (state: TaskFoldState) =>
    decideNext({ state, scenario: withHandOffs(SCENARIO, state), workNowMs: 0, live: {} }).action;

  it('blocked parent, child not started: settle-hand-off cancelled, never start-step hand-off-1', () => {
    const u = newId();
    const h = newId();
    const state = foldOf((add) => {
      parentWith(add, u, h, 'blocked');
    });
    const parent = Object.keys(state.steps)[0]!;
    expect(state.steps[parent]?.state).toBe('checking');
    expect(decide(state)).toMatchObject({
      kind: 'settle-hand-off',
      handOffId: h,
      outcome: 'cancelled',
      childStepId: null,
    });
  });

  it('a settled one lets the parent judgement go on: no child start, no wait for it', () => {
    const u = newId();
    const h = newId();
    const state = foldOf((add) => {
      parentWith(add, u, h, 'blocked');
      add('handoff.settled', {
        handOffId: h,
        outcome: 'cancelled',
        childStepId: null,
        reason: 'parent step claimed blocked before the hand-off started',
      });
    });
    expect(decide(state)).not.toMatchObject({ stepDefId: 'hand-off-1' });
    expect(decide(state)).not.toMatchObject({ kind: 'settle-hand-off' });
  });

  it('near-miss: a child step that already runs is left alone', () => {
    const u = newId();
    const h = newId();
    const child = newId();
    const state = foldOf((add) => {
      parentWith(add, u, h, 'blocked');
      add('step.started', {
        stepId: child,
        unitId: u,
        stepKind: 'work',
        stepDefId: 'hand-off-1',
        round: 0,
        scenario: created.scenario,
        budgetMs: 0,
      });
      add('step.transition', { stepId: child, event: 'start', from: 'queued', to: 'running' });
    });
    expect(decide(state)).not.toMatchObject({ kind: 'settle-hand-off' });
    expect(decide(state)).toMatchObject({ kind: 'run-step', stepId: child });
  });
});
