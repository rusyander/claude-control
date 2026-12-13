import type { StepDef } from '@agentdeck/contracts/core/scenario';
import { describe, expect, it } from 'vitest';
import type { TaskFoldState, UnitRecord } from '../../journal/reduce/reduce.types.ts';
import type { Attempt, UnitView } from './next.types.ts';
import { tailStep } from './publish.ts';

/**
 * Хвост после публикации (05 §After publish) у шага ответа ревьюерам: без открытых нитей ядро
 * его пропускает «no-threads» — кроме носителя доработки (P162, `created.reworkOf`): его работа —
 * слово человека в запросе, шаг идёт до первой сдачи, а не пропускается.
 */

const UNIT = 'u0';
const SOURCE = '01a1c5a9-d69d-7000-a6e9-c492e202a847';
const ANSWER = { id: 'answer-reviewers', kind: 'answer-reviewers' } as unknown as StepDef;

function stateOf(reworkOf?: { taskId: string }): TaskFoldState {
  return {
    created: { scenario: { id: 'answer-reviewers' }, ...(reworkOf ? { reworkOf } : {}) },
    publication: {},
  } as unknown as TaskFoldState;
}

function viewOf(...answers: Attempt['rec']['state'][]): UnitView {
  const list = answers.map((state, i) => ({
    stepId: `s${i}`,
    rec: { state, round: i, startedSeq: 10 + i } as Attempt['rec'],
  }));
  return { unitId: UNIT, byDef: new Map([[ANSWER.id, list]]), active: null };
}

const unit = (state: UnitRecord['state']) => ({ state }) as UnitRecord;

describe('tailStep: answer-reviewers without open threads', () => {
  it('a plain carrier: published → the core skips the answer step as no-threads', () => {
    const got = tailStep(stateOf(), viewOf(), unit('published'), ANSWER);
    expect(got).toMatchObject({ kind: 'skip-step', stepDefId: ANSWER.id, basis: 'core' });
    expect((got as { reason: string }).reason).toMatch(/^no-threads/);
  });

  it('a rework carrier: published → answering on the human note, then the answer step runs (no skip)', () => {
    const state = stateOf({ taskId: SOURCE });
    expect(tailStep(state, viewOf(), unit('published'), ANSWER)).toMatchObject({
      kind: 'end-unit',
      event: 'threads-found',
      reason: `rework of task ${SOURCE}: the human note is the work`,
    });
    expect(tailStep(state, viewOf(), unit('answering'), ANSWER)).toBeNull();
    expect(tailStep(state, viewOf('failed'), unit('answering'), ANSWER)).toBeNull();
  });

  it('a rework carrier whose answer step is done: no second round, the tail skips as usual', () => {
    const got = tailStep(stateOf({ taskId: SOURCE }), viewOf('done'), unit('answering'), ANSWER);
    expect(got).toMatchObject({ kind: 'skip-step', round: 1 });
  });
});
