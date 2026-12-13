import type { JournalKind, JournalLine } from '@agentdeck/contracts/core/journal';
import { describe, expect, it } from 'vitest';
import { initialState, reduce } from '../../journal/reduce/reduce.ts';
import type { TaskFoldState } from '../../journal/reduce/reduce.types.ts';
import { newId } from '../../lib/ids/uuidv7.ts';
import { openAfterPublish } from '../requirements/after-publish.ts';
import { presetOf } from '../scenario/presets.ts';
import { roundCapKey } from './active.ts';
import { CONDUCTOR_ANSWERS } from './answers.ts';
import { decideNext } from './next.ts';
import type { NextAction, OpenAfterPublish, UnitView } from './next.types.ts';
import { tailStep } from './publish.ts';

/**
 * Круг шага ответа на требование, открывшееся после MR (остаток D5), идёт под пределом кругов
 * G14, как круги ревью: сверх него — вопрос точки 6, а не ещё один круг. Суд — настоящие
 * `tailStep` и `openAfterPublish`, журнал и свёртку задаёт тест.
 */

const DEF = { id: 'answer-reviewers', kind: 'answer-reviewers', roundCap: 2 } as never;

function stateOf(asks: Record<string, unknown> = {}): TaskFoldState {
  const unit = (state: string) => ({ state, splitId: 's', role: 'implement', after: [] });
  return {
    units: { web: unit('answering'), api: unit('running') },
    splits: { s: { units: ['web', 'api'], state: 'accepted' } },
    steps: {},
    publication: {},
    asks,
    requirements: { a: { ordinal: 1, text: 'web.ts exports web', verdict: 'open' } },
  } as unknown as TaskFoldState;
}

/** Попытки шага ответа: круг, строка старта, сдана. */
function viewOf(attempts: { round: number; startedSeq: number }[]): UnitView {
  return {
    unitId: 'web',
    byDef: new Map([
      [
        'answer-reviewers',
        attempts.map((a, i) => ({ stepId: `s${i}`, rec: { ...a, state: 'done' } })),
      ],
    ]),
  } as unknown as UnitView;
}

const line = (seq: number, kind: string, data: Record<string, unknown>) =>
  ({ seq, kind, data }) as unknown as JournalLine;

describe('answer round after MR counts toward the round cap (F-07)', () => {
  const open: OpenAfterPublish = { labels: ['R1'], sinceSeq: 60 };
  const tail = (
    state: TaskFoldState,
    attempts: { round: number; startedSeq: number }[],
    o: OpenAfterPublish | undefined = open,
  ): NextAction | null => tailStep(state, viewOf(attempts), state.units['web']!, DEF, o);

  it('under the cap the owed answer starts the next round', () => {
    expect(tail(stateOf(), [{ round: 1, startedSeq: 50 }])).toEqual({
      kind: 'start-step',
      unitId: 'web',
      stepDefId: 'answer-reviewers',
      round: 2,
      why: 'stale',
    });
  });

  it('past the cap the owed answer raises the point 6 question instead of a round', () => {
    const got = tail(stateOf(), [{ round: 2, startedSeq: 50 }]);
    expect(got).toMatchObject({
      kind: 'raise',
      point: 6,
      stepId: 's0',
      dedupe: roundCapKey('web', 'answer-reviewers', 3),
      capStep: false,
    });
  });

  it('the human answer «stop» closes the unit, «one more round» starts the round', () => {
    const dedupe = roundCapKey('web', 'answer-reviewers', 3);
    const asked = (answer: string) =>
      stateOf({ ask1: { dedupe, answer, state: 'answered', ts: 1 } });
    const attempts = [{ round: 2, startedSeq: 50 }];
    expect(tail(asked(CONDUCTOR_ANSWERS.roundCap.en.stop), attempts)).toMatchObject({
      kind: 'end-unit',
      unitId: 'web',
      event: 'close',
    });
    expect(tail(asked(CONDUCTOR_ANSWERS.roundCap.en.more), attempts)).toMatchObject({
      kind: 'start-step',
      round: 3,
    });
  });

  it('a verdict flipping open ↔ unknown inside an open requirement does not owe another round', () => {
    const lines = [
      line(5, 'requirement.extracted', { requirementId: 'a' }),
      line(65, 'requirement.verdict', { requirementId: 'a', verdict: 'unknown' }),
      line(75, 'requirement.verdict', { requirementId: 'a', verdict: 'open' }),
      line(85, 'requirement.verdict', { requirementId: 'a', verdict: 'unknown' }),
    ];
    const state = stateOf();
    const got = openAfterPublish(state, lines)['web'];
    expect(got).toEqual({ labels: ['R1'], sinceSeq: 5 });
    // Ответ сдан на строке 50 > 5: ни одного нового круга, сколько бы раз вердикт ни менялся.
    expect(tail(state, [{ round: 0, startedSeq: 50 }], got)).not.toMatchObject({
      kind: 'start-step',
    });
  });

  it('a requirement closed and then reopened is owed an answer again', () => {
    const lines = [
      line(5, 'requirement.extracted', { requirementId: 'a' }),
      line(65, 'requirement.verdict', { requirementId: 'a', verdict: 'covered' }),
      line(75, 'requirement.verdict', { requirementId: 'a', verdict: 'open' }),
    ];
    const state = stateOf();
    const got = openAfterPublish(state, lines)['web'];
    expect(got?.sinceSeq).toBe(75);
    expect(tail(state, [{ round: 0, startedSeq: 70 }], got)).toMatchObject({
      kind: 'start-step',
      round: 1,
    });
  });
});

/**
 * Конец задачи по свёртке настоящих строк журнала (rr-l-01 9f47): провал итога прошёл, круги правки
 * сменили дерево, единицу закрыл предел кругов. Причина задачи — этот предел, а не красный
 * давний; и конец каждой закрытой единицы доходит до причины, не только первой.
 */
describe('task end names the round cap that closed the unit (rr-l-01 9f47)', () => {
  const TASK = newId();
  const FEATURE = presetOf({ id: 'feature', version: 1 })!;
  const RED = 'gate-red: compose-refused: red-unchanged js:test:. (defect: красный)';
  type Add = (kind: JournalKind, data: unknown, x?: object) => void;

  function fold(build: (add: Add) => void): TaskFoldState {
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

  const EVENTS = {
    done: [
      ['start', 'queued', 'running'],
      ['check', 'running', 'checking'],
      ['checked-green', 'checking', 'done'],
    ],
    failed: [
      ['start', 'queued', 'running'],
      ['fail', 'running', 'failed'],
    ],
    skipped: [['skip', 'queued', 'skipped']],
  } as const;

  function step(
    add: Add,
    unitId: string,
    defId: string,
    round: number,
    end: keyof typeof EVENTS,
    reason: string = end,
  ): string {
    const stepId = newId();
    const stepKind = FEATURE.steps.find((s) => s.id === defId)?.kind ?? defId;
    add('step.started', {
      stepId,
      unitId,
      stepKind,
      stepDefId: defId,
      round,
      scenario: { id: 'feature', version: 1 },
      budgetMs: 0,
    });
    for (const [event, from, to] of EVENTS[end])
      add('step.transition', { stepId, event, from, to });
    add('step.ended', { stepId, outcome: end, basis: 'core', reason });
    return stepId;
  }

  function unit(add: Add, unitId: string): void {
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

  function start(add: Add): void {
    add('task.created', {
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
    });
    add('task.transition', { taskId: TASK, event: 'launch', from: 'draft', to: 'running' });
  }

  const upToGate = (add: Add, u: string): void => {
    unit(add, u);
    for (const id of ['intake', 'plan', 'work', 'review']) step(add, u, id, 0, 'done');
    step(add, u, 'fix', 0, 'skipped', 'review-clean: no blocking findings');
  };

  const closeUnit = (add: Add, u: string): void =>
    add('unit.transition', { unitId: u, event: 'close', from: 'running', to: 'closed' });

  /** Вопрос предела кругов на шаге и ответ человека; единица закрыта. */
  function capClosed(add: Add, u: string, atStep: string, answer: string): void {
    const askId = newId();
    add(
      'human.asked',
      {
        askId,
        point: 6,
        source: 'round-cap',
        dedupe: roundCapKey(u, 'review', 3),
        question: 'q',
        options: [],
        defaultAction: null,
      },
      { stepId: atStep },
    );
    add('human.answered', { askId, answer });
    closeUnit(add, u);
  }

  const endOf = (state: TaskFoldState): NextAction =>
    decideNext({ state, scenario: FEATURE, workNowMs: 0, live: {} }).action;
  const reasonOf = (a: NextAction): string => ('reason' in a ? a.reason : '');

  it('final-gate failed, fix rounds ran, round cap answered stop: the reason cites the round cap, not the old gate red', () => {
    const u = newId();
    const stop = CONDUCTOR_ANSWERS.roundCap.ru.stop;
    const state = fold((add) => {
      start(add);
      upToGate(add, u);
      step(add, u, 'final-gate', 1, 'failed', RED);
      step(add, u, 'fix', 2, 'done');
      step(add, u, 'review', 2, 'done');
      const lastFix = step(add, u, 'fix', 2, 'done');
      capClosed(add, u, lastFix, stop);
    });
    const got = endOf(state);
    expect(got.kind).toBe('fail-task');
    expect(reasonOf(got)).toMatch(/round cap at fix r2/);
    expect(reasonOf(got)).toContain(`answered «${stop}»`);
    expect(reasonOf(got)).not.toContain('final-gate:');
  });

  it('a failed attempt followed only by skipped steps is still the unit end', () => {
    const u = newId();
    const state = fold((add) => {
      start(add);
      upToGate(add, u);
      step(add, u, 'final-gate', 1, 'failed', RED);
      step(add, u, 'final-gate', 2, 'skipped', 'skipped');
      closeUnit(add, u);
    });
    const got = endOf(state);
    expect(got.kind).toBe('fail-task');
    expect(reasonOf(got)).toContain(`unit ${u}: final-gate: ${RED}`);
  });

  it('a closed unit with no round-cap ask keeps the plain reason', () => {
    const u = newId();
    const state = fold((add) => {
      start(add);
      upToGate(add, u);
      closeUnit(add, u);
    });
    expect(endOf(state)).toEqual({
      kind: 'fail-task',
      reason: `unit ${u}: closed before ready to publish`,
    });
  });

  it('the real end of every closed unit reaches the task reason, not only the first', () => {
    const a = newId();
    const b = newId();
    const stop = CONDUCTOR_ANSWERS.roundCap.ru.stop;
    const state = fold((add) => {
      start(add);
      upToGate(add, a);
      step(add, a, 'final-gate', 1, 'failed', RED);
      closeUnit(add, a);
      upToGate(add, b);
      const lastFix = step(add, b, 'fix', 2, 'done');
      capClosed(add, b, lastFix, stop);
    });
    const reason = reasonOf(endOf(state));
    expect(reason).toContain(`unit ${a}: final-gate: ${RED}`);
    expect(reason).toContain(`unit ${b}: closed before ready to publish: round cap at fix r2`);
  });
});
