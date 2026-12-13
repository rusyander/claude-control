import type { Scenario } from '@agentdeck/contracts/core/scenario';
import { describe, expect, it } from 'vitest';
import { presetStep } from '../conductor/scenario/presets.ts';
import { initialState } from '../journal/reduce/reduce.ts';
import type { HandOffFold, TaskFoldState } from '../journal/reduce/reduce.types.ts';
import { stepDefOf } from './session-state.ts';

/**
 * Шаг передачи куска (P228) — определение, производное от сценария (`withHandOffs`), а не его строка.
 * Состояние сессии такого шага обязано его найти: иначе `GET /v1/session/state` сессии куска
 * отвечал бы «определение шага не найдено», хотя шаг идёт.
 */

const SCENARIO: Scenario = {
  id: 's',
  version: 1,
  title: 't',
  steps: [presetStep('work', 'work', 'Работа', [])],
};

const fold: HandOffFold = {
  parentStepId: 'p1',
  unitId: 'u1',
  defId: 'hand-off-1',
  what: 'set a',
  paths: ['src/a.ts'],
  check: 'unit-tests',
  seq: 5,
  settled: null,
};

const stateWith = (handOffs: Record<string, HandOffFold>): TaskFoldState =>
  ({
    ...initialState('t'),
    steps: {
      p1: { unitId: 'u1', stepDefId: 'work', round: 0, state: 'running', startedSeq: 1 },
      c1: { unitId: 'u1', stepDefId: 'hand-off-1', round: 0, state: 'running', startedSeq: 6 },
    },
    scenario: { ref: { id: 's', version: 1 }, pending: null, rejected: 0 },
    handOffs,
  }) as unknown as TaskFoldState;

describe('stepDefOf — the derived hand-off step', () => {
  it('finds the definition of a hand-off child step that the scenario itself does not hold', () => {
    const def = stepDefOf(stateWith({ h1: fold }), 'c1', () => SCENARIO);
    expect(def?.id).toBe('hand-off-1');
    expect(def?.gate).toEqual([{ kind: 'check-green', checkId: 'unit-tests' }]);
    expect(def?.knowledge?.text).toContain('Touch only these paths: src/a.ts.');
  });

  it('without the hand-off in the fold the child step has no definition', () => {
    expect(stepDefOf(stateWith({}), 'c1', () => SCENARIO)).toBeNull();
  });

  it('an ordinary scenario step is still found', () => {
    expect(stepDefOf(stateWith({ h1: fold }), 'p1', () => SCENARIO)?.id).toBe('work');
  });
});

describe('stepDefOf — the derived fusion candidate step (F-249)', () => {
  const D = {
    adapter: 'claude',
    route: { kind: 'cli-login' as const, id: 'claude-login' },
    modelPattern: '*',
  };
  const QWEN = {
    adapter: 'qwen',
    route: { kind: 'local' as const, id: 'local:own' },
    modelPattern: 'qwen-coder',
    roles: ['plan' as const],
  };
  const planScenario: Scenario = {
    id: 's',
    version: 1,
    title: 't',
    steps: [presetStep('plan', 'plan', 'План', [])],
  };
  const pinned = (fusion: boolean): TaskFoldState =>
    ({
      ...initialState('t'),
      created: {
        defaultAdapter: 'claude',
        allowedRoutes: [D, QWEN],
        repos: [{ repoKey: 'r1', path: '/r', baseRef: 'main' }],
        lead: { profile: 'balanced', ...(fusion ? { fusion: true } : {}) },
      },
      lead: { card: null, taskClass: { class: 'L', seq: 1 } },
      steps: {
        c1: { unitId: 'u1', stepDefId: 'plan-fusion-1', round: 0, state: 'running', startedSeq: 3 },
      },
      scenario: { ref: { id: 's', version: 1 }, pending: null, rejected: 0 },
    }) as unknown as TaskFoldState;

  it('finds the candidate plan step of a task pinned with fusion, which the scenario itself does not hold', () => {
    const def = stepDefOf(pinned(true), 'c1', () => planScenario);
    expect(def?.id).toBe('plan-fusion-1');
    expect(def?.kind).toBe('plan');
  });

  it('a task not pinned with fusion has no definition for that step', () => {
    expect(stepDefOf(pinned(false), 'c1', () => planScenario)).toBeNull();
  });
});
