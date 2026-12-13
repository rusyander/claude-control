import type { StepDef } from '@agentdeck/contracts/core/scenario';
import { describe, expect, it } from 'vitest';
import { initialState } from '../../journal/reduce/reduce.ts';
import type { AskRecord, StepRecord, TaskFoldState } from '../../journal/reduce/reduce.types.ts';
import { activeAction, budgetKey } from './active.ts';
import type { Attempt, NextAction, NextInput, UnitView } from './next.types.ts';
import { exhaustedKey, overTokens, tokenBudgetKey, windowAction } from './window.ts';

/**
 * Остановка шага по ОТВЕТУ человека (срок, токены, исчерпанный маршрут) несёт `byHuman: true` в самом
 * действии `stop-step` (F-23/F-61): исполнитель пишет его в `step.ended`, суд делегата читает признак
 * раньше хвоста причины. Остановка, которую решило само ядро или сценарий, признака не несёт.
 * Суд настоящий (`activeAction`, `windowAction`, `overTokens`) над свёрткой с отвеченным вопросом.
 */

const TASK = '01a00000-0000-7000-8000-000000000001';
const STEP = '01a00000-0000-7000-8000-000000000002';
const ASK = '01a00000-0000-7000-8000-000000000003';
const STOP = 'Остановить шаг';

const def = (over: Partial<StepDef> = {}): StepDef =>
  ({
    id: 'work',
    kind: 'work',
    title: 'Работа',
    overBudget: 'ask',
    budget: { minutes: 1 },
    ...over,
  }) as unknown as StepDef;

const record = (over: Partial<StepRecord> = {}): StepRecord =>
  ({
    state: 'running',
    unitId: null,
    stepKind: 'work',
    stepDefId: 'work',
    round: 0,
    startedSeq: 1,
    budgetMs: 100,
    workAtStart: 0,
    extensions: 0,
    reminders: 0,
    remindedTurns: [],
    stops: [],
    ...over,
  }) as unknown as StepRecord;

/** Свёртка с одним вопросом и его ответом; `answer` без значения — вопрос открыт. */
function stateWith(
  rec: StepRecord,
  ask?: { source: AskRecord['source']; dedupe: string; answer: string },
): TaskFoldState {
  const base = initialState(TASK);
  return {
    ...base,
    steps: { [STEP]: rec },
    asks: ask
      ? {
          [ASK]: {
            state: 'answered',
            point: 7,
            source: ask.source,
            dedupe: ask.dedupe,
            stepId: STEP,
            lateAnswer: false,
            defaultAction: null,
            answer: ask.answer,
          } as AskRecord,
        }
      : {},
  };
}

const attempt = (rec: StepRecord): Attempt => ({ stepId: STEP, rec });
const view = { unitId: 'u1' } as unknown as UnitView;

function active(state: TaskFoldState, stepDef: StepDef): NextAction {
  const rec = state.steps[STEP] as StepRecord;
  const input = {
    state,
    scenario: { id: 's', version: 1, title: 't', steps: [stepDef] },
    workNowMs: 10_000,
    live: {},
  } as unknown as NextInput;
  return activeAction(input, input.scenario, view, attempt(rec));
}

const humanStop = (a: NextAction) => {
  expect(a).toMatchObject({ kind: 'stop-step', stepId: STEP, byHuman: true });
};
const coreStop = (a: NextAction) => {
  expect(a).toMatchObject({ kind: 'stop-step', stepId: STEP });
  expect(a).not.toHaveProperty('byHuman');
};

describe('stop-step caused by a human answer carries byHuman (F-23/F-61)', () => {
  it('time budget, answer «stop» on a running step (overBudget)', () => {
    const rec = record();
    const a = active(
      stateWith(rec, { source: 'budget', dedupe: budgetKey(STEP, 0), answer: STOP }),
      def(),
    );
    humanStop(a);
    expect((a as { reason: string }).reason).toMatch(/, human stop$/);
  });

  it('answered exhausted-route question of a step waiting for the human (waitingHuman)', () => {
    const rec = record({ state: 'waiting-human' });
    humanStop(
      active(
        stateWith(rec, { source: 'budget', dedupe: exhaustedKey('local:own', STEP), answer: STOP }),
        def(),
      ),
    );
  });

  it('answered time-budget question of a step waiting for the human (waitingHuman)', () => {
    const rec = record({ state: 'waiting-human' });
    humanStop(
      active(stateWith(rec, { source: 'budget', dedupe: budgetKey(STEP, 0), answer: STOP }), def()),
    );
  });

  it('token budget, answer «stop» (overTokens)', () => {
    const state = stateWith(record(), {
      source: 'budget',
      dedupe: tokenBudgetKey(STEP, 5),
      answer: STOP,
    });
    humanStop(overTokens(state, def(), attempt(record()), 10, 5));
  });

  it('exhausted route held by the window, answer «stop» (windowAction)', () => {
    const state = stateWith(record(), {
      source: 'budget',
      dedupe: exhaustedKey('local:own', STEP),
      answer: STOP,
    });
    const win = {
      routeId: 'local:own',
      decisions: [
        {
          routeId: 'local:own',
          limitKind: 'window' as const,
          verdict: 'exhausted' as const,
          defer: [],
          resumeAt: null,
          reasons: [],
        },
      ],
    };
    humanStop(windowAction(state, def(), attempt(record()), undefined, win) as NextAction);
  });
});

describe('stop-step the core or the scenario decides carries no byHuman', () => {
  it('scenario overBudget: stop', () => {
    coreStop(active(stateWith(record()), def({ overBudget: 'stop' })));
  });

  it('once-more spent: the second overrun stops without a human', () => {
    coreStop(active(stateWith(record({ extensions: 1 })), def({ overBudget: 'once-more' })));
  });

  it('a protected-root stop signal on the step', () => {
    coreStop(active(stateWith(record({ stops: ['forged-publish: x'] })), def()));
  });

  it('token overrun with overBudget: stop', () => {
    coreStop(
      overTokens(stateWith(record()), def({ overBudget: 'stop' }), attempt(record()), 10, 5),
    );
  });
});
