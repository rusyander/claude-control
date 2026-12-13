import type { StepDef } from '@agentdeck/contracts/core/scenario';
import { describe, expect, it } from 'vitest';
import { initialState } from '../../journal/reduce/reduce.ts';
import type {
  SessionRecord,
  StepRecord,
  TaskFoldState,
} from '../../journal/reduce/reduce.types.ts';
import { routingFacts } from './routing-facts.ts';

/**
 * Плановый маршрут судьи слияния (этап 18, P229c) не идёт за кандидатами: их сеансы стоят на
 * чужих CLI своих слотов, и если бы судья считал их сеансами задачи, его `startedOn` уехал бы на
 * последнего кандидата. Свёртка — `initialState` с шагами и сеансами, какие пишет настоящий журнал;
 * судится настоящий `routingFacts`.
 */

const stepRec = (stepDefId: string, round = 0): StepRecord =>
  ({
    state: 'done',
    unitId: null,
    stepKind: 'plan',
    stepDefId,
    round,
    startedSeq: 1,
    budgetMs: 1,
    workAtStart: 0,
    extensions: 0,
    reminders: 0,
    remindedTurns: [],
    stops: [],
  }) as unknown as StepRecord;

const sessionOn = (
  stepId: string,
  adapter: string,
  route: { kind: string; id: string },
): SessionRecord => ({ state: 'ended', stepId, adapter, route }) as unknown as SessionRecord;

const QWEN = { kind: 'local', id: 'local:own' };
const CLAUDE = { kind: 'cli-login', id: 'cli-login:claude' };

const stateOf = (
  steps: Record<string, StepRecord>,
  sessions: Record<string, SessionRecord>,
): TaskFoldState => ({
  ...initialState('0190a000-0000-7000-8000-0000000000ff'),
  steps,
  sessions,
});

const JUDGE = { stepId: null, unitId: null, def: { id: 'plan', kind: 'plan' } as StepDef };

describe('stage 18 P229c routing facts: the judge does not follow the candidate sessions', () => {
  it('only a candidate session on a foreign CLI exists: the judge has no planned route to hold, nothing from the candidate', () => {
    const state = stateOf({ c1: stepRec('plan-fusion-1') }, { s1: sessionOn('c1', 'qwen', QWEN) });
    const got = routingFacts(state, [], JUDGE);
    expect(got.startedOn).toBeUndefined();
    expect(got.started).toBe(false);
  });

  it('a candidate session after the judge own attempt: the planned route stays the judge route, not the candidate', () => {
    const state = stateOf(
      { j0: stepRec('plan'), c1: stepRec('plan-fusion-1') },
      { s0: sessionOn('j0', 'claude', CLAUDE), s1: sessionOn('c1', 'qwen', QWEN) },
    );
    expect(routingFacts(state, [], JUDGE).startedOn).toEqual({
      adapter: 'claude',
      route: CLAUDE,
    });
  });

  it('a task with no candidate and no delegate keeps the plain launch choice: no started facts at all', () => {
    const state = stateOf({ j0: stepRec('plan') }, { s0: sessionOn('j0', 'claude', CLAUDE) });
    const got = routingFacts(state, [], JUDGE);
    expect(got.startedOn).toBeUndefined();
    expect(got.started).toBeUndefined();
  });
});
