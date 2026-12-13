import { describe, expect, it } from 'vitest';
import type { WindowDecision } from '@agentdeck/contracts/core/economy';
import type { JournalKind, JournalLine } from '@agentdeck/contracts/core/journal';
import type { Scenario } from '@agentdeck/contracts/core/scenario';
import { initialState, reduce } from '../../journal/reduce/reduce.ts';
import type { TaskFoldState } from '../../journal/reduce/reduce.types.ts';
import { newId } from '../../lib/ids/uuidv7.ts';
import { withFusion } from '../fusion/index.ts';
import { presetStep } from '../scenario/presets.ts';
import { decideNext } from './next.ts';

/**
 * Суд `decideNext` над шагом плана-кандидата (этап 18, P229a): кандидаты `plan-fusion-<k>` идут
 * только в первой единице задачи, до точки деления плана. Кусок деления идёт тем же сценарием
 * (`withFusion` в `run.ts ctxFor`), и без своего пропуска запускал сеанс кандидата в каждом куске
 * (сухой прогон WP13 12.12: по сеансу на кусок, единица интеграции пропускала слот своим правилом).
 */

const TASK = newId();
const SCENARIO: Scenario = {
  id: 'lead',
  version: 2,
  title: 't',
  steps: [
    presetStep('intake', 'intake', 'Разбор', []),
    presetStep('plan', 'plan', 'План', ['intake']),
    presetStep('work', 'work', 'Работа', ['plan']),
  ],
};

const D = {
  adapter: 'claude',
  route: { kind: 'cli-login', id: 'claude-login' },
  modelPattern: '*',
};
const PLANNER = {
  adapter: 'qwen',
  route: { kind: 'local', id: 'local:own' },
  modelPattern: 'qwen-coder',
  roles: ['plan'],
};

const created = {
  title: 't',
  repos: [],
  build: 'b',
  scenario: { id: 'lead', version: 2 },
  profilePins: [],
  modelCeiling: null,
  userLayerHash: null,
  envPin: '',
  requirementsSource: 'text',
  allowedRoutes: [D, PLANNER],
  routesSourceLevel: 2,
  defaultAdapter: 'claude',
  lead: { profile: 'balanced', fusion: true },
  origin: null,
  launchPolicy: 'auto',
  ciWait: false,
};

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

function unit(add: Add, unitId: string, splitId: string | null): void {
  add('unit.created', {
    unitId,
    name: splitId === null ? 'root' : 'piece-1',
    repoKey: 'r1',
    branch: `b-${unitId}`,
    ownedPaths: splitId === null ? [] : ['src/a.ts'],
    after: [],
    contract: false,
    splitId,
  });
  add('unit.transition', { unitId, event: 'start', from: 'planned', to: 'running' });
}

/** Сданный шаг `defId` единицы (`step.started` → `checked-green` → `step.ended done`). */
function done(add: Add, unitId: string, defId: string): void {
  const stepId = newId();
  add('step.started', {
    stepId,
    unitId,
    stepKind: defId,
    stepDefId: defId,
    round: 0,
    scenario: created.scenario,
    budgetMs: 0,
  });
  for (const [event, from, to] of [
    ['start', 'queued', 'running'],
    ['check', 'running', 'checking'],
    ['checked-green', 'checking', 'done'],
  ])
    add('step.transition', { stepId, event, from, to });
  add('step.ended', { stepId, outcome: 'done', basis: 'core', reason: 'done' });
}

/** Задача XL со слиянием: класс решён, разбор единицы сдан. */
function task(add: Add): void {
  add('task.created', created);
  add('task.transition', { taskId: TASK, event: 'launch', from: 'draft', to: 'running' });
  add('decision', { class: 'classify', output: { class: 'XL' } });
}

/** Как `run.ts ctxFor`: сценарий задачи с производными шагами кандидатов. */
const decide = (state: TaskFoldState) =>
  decideNext({ state, scenario: withFusion(SCENARIO, state), workNowMs: 0, live: {} }).action;

/** Кандидат 1 после `start`: `queued` (шаг начат) или `running`; `stepId` — ключ окна и живого факта. */
function candidate(add: Add, root: string, running: boolean): string {
  const stepId = newId();
  add('step.started', {
    stepId,
    unitId: root,
    stepKind: 'plan',
    stepDefId: 'plan-fusion-1',
    round: 0,
    scenario: created.scenario,
    budgetMs: 0,
  });
  if (running) add('step.transition', { stepId, event: 'start', from: 'queued', to: 'running' });
  return stepId;
}

const closedWindow = (verdict: 'refused' | 'exhausted') => ({
  routeId: 'local:own',
  decisions: [
    {
      routeId: 'local:own',
      limitKind: 'window' as const,
      verdict,
      defer: [],
      resumeAt: null,
      reasons: [],
    },
  ],
});

describe('decideNext: a fusion candidate never waits for its slot window, queued or running (P229a, F-17)', () => {
  const facts = {
    none: undefined,
    ended: { sessionId: 's', turnEnd: null, ended: true, safe: false },
    'live-safe': { sessionId: 's', turnEnd: null, ended: false, safe: true },
    'live-unsafe': { sessionId: 's', turnEnd: null, ended: false, safe: false },
  } as const;
  for (const running of [false, true])
    for (const verdict of ['refused', 'exhausted'] as const)
      for (const [name, fact] of Object.entries(facts)) {
        // Без живого шага `queued` факта не бывает — суд читает только окно.
        if (!running && fact) continue;
        it(`${running ? 'running' : 'queued'} candidate, window ${verdict}, session ${name} → stop-step no-route`, () => {
          const root = newId();
          let stepId = '';
          const state = fold((add) => {
            task(add);
            unit(add, root, null);
            done(add, root, 'intake');
            stepId = candidate(add, root, running);
          });
          const action = decideNext({
            state,
            scenario: withFusion(SCENARIO, state),
            workNowMs: 0,
            live: fact ? { [stepId]: fact } : {},
            windows: { [stepId]: closedWindow(verdict) },
          }).action;
          expect(action).toMatchObject({ kind: 'stop-step', stepId });
          expect((action as { reason: string }).reason).toMatch(/^no-route: a fusion candidate/);
        });
      }
});

describe('F-275 the no-route stop is the fusion candidate rule only', () => {
  const queuedStep = (defId: string, add: Add, unitId: string): string => {
    const stepId = newId();
    add('step.started', {
      stepId,
      unitId,
      stepKind: defId === 'work' ? 'work' : 'plan',
      stepDefId: defId,
      round: 0,
      scenario: created.scenario,
      budgetMs: 0,
    });
    return stepId;
  };
  const decideWith = (
    defId: string,
    window: { routeId: string; decisions: readonly WindowDecision[] },
  ) => {
    const root = newId();
    let stepId = '';
    const state = fold((add) => {
      task(add);
      unit(add, root, null);
      done(add, root, 'intake');
      stepId = queuedStep(defId, add, root);
    });
    return decideNext({
      state,
      scenario: withFusion(SCENARIO, state),
      workNowMs: 0,
      live: {},
      windows: { [stepId]: window },
    }).action;
  };

  it.each(['refused', 'exhausted'] as const)(
    'the same %s window on a queued work step does not stop it with no-route',
    (verdict) => {
      const action = decideWith('work', closedWindow(verdict));
      expect(action.kind).not.toBe('stop-step');
      expect(decideWith('plan-fusion-1', closedWindow(verdict)).kind).toBe('stop-step');
    },
  );

  it('a candidate whose window only defers to a reset time is stopped as well: it never waits', () => {
    const deferred = {
      routeId: 'local:own',
      decisions: [
        {
          routeId: 'local:own',
          limitKind: 'window' as const,
          verdict: 'refused' as const,
          defer: ['work' as const],
          resumeAt: 9_999_999,
          reasons: [],
        },
      ],
    };
    expect(decideWith('plan-fusion-1', deferred)).toMatchObject({
      kind: 'stop-step',
      reason: expect.stringMatching(/^no-route: a fusion candidate/),
    });
  });
});

describe('decideNext: fusion candidates only before the plan split (P229a)', () => {
  it('the first unit of the task starts candidate 1 after intake', () => {
    const root = newId();
    const state = fold((add) => {
      task(add);
      unit(add, root, null);
      done(add, root, 'intake');
    });
    expect(state.lead?.taskClass?.class).toBe('XL');
    expect(decide(state)).toEqual({
      kind: 'start-step',
      unitId: root,
      stepDefId: 'plan-fusion-1',
      round: 0,
      why: 'first',
    });
  });

  it('a piece of the split skips the candidate slot with a fusion reason, no candidate session starts', () => {
    const root = newId();
    const piece = newId();
    const state = fold((add) => {
      task(add);
      unit(add, root, null);
      done(add, root, 'intake');
      done(add, root, 'plan-fusion-1');
      done(add, root, 'plan');
      add('unit.transition', { unitId: root, event: 'close', from: 'running', to: 'closed' });
      unit(add, piece, newId());
      done(add, piece, 'intake');
    });
    const action = decide(state);
    expect(action).toMatchObject({
      kind: 'skip-step',
      unitId: piece,
      stepDefId: 'plan-fusion-1',
      round: 0,
      basis: 'core',
    });
    expect((action as { reason: string }).reason).toBe(
      `fusion: unit ${piece} is a piece of the split: candidate plans run only in the task's first unit, before the plan split; candidate plan 1 skipped, the plan runs on the default provider`,
    );
  });
});
