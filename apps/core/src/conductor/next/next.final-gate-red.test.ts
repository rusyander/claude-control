import { describe, expect, it } from 'vitest';
import type { JournalKind, JournalLine } from '@agentdeck/contracts/core/journal';
import { initialState, reduce } from '../../journal/reduce/reduce.ts';
import type { TaskFoldState } from '../../journal/reduce/reduce.types.ts';
import { newId } from '../../lib/ids/uuidv7.ts';
import { presetOf } from '../scenario/presets.ts';
import {
  codeRemedies,
  ENV_ONLY_UNMET,
  fixFor,
  gateRedItems,
  gateRedReason,
} from './final-gate-red.ts';
import { latest, staleBy, unitView } from './attempts.ts';
import { decideNext } from './next.ts';

/**
 * Суд `decideNext` над свёрткой настоящих строк журнала: красная финальная проверка `gate-red`
 * (ts-s-01d) и повтор публикации после средства, сменившего дерево (be-m-01e). Стенд исполнителя
 * (`run/run.final-gate-red.test.ts`) гонит те же пути целиком; здесь ветки по одной.
 */

const TASK = newId();
const FEATURE = presetOf({ id: 'feature', version: 1 })!;
const NO_FIX = presetOf({ id: 'answer-reviewers', version: 1 })!;
const LINT = { code: 'red-unchanged', subject: 'js:lint:. (defect: красный)' };
const ENV = { code: 'service-env', subject: 'js:test:. (env: нет вердикта)' };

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

function unitOf(add: Add, unitId: string, role?: string): void {
  add('unit.created', {
    unitId,
    name: 'u',
    repoKey: 'r1',
    branch: 'b',
    ownedPaths: [],
    after: [],
    contract: false,
    splitId: null,
    ...(role ? { role } : {}),
  });
  add('unit.transition', { unitId, event: 'start', from: 'planned', to: 'running' });
}

type End = 'done' | 'failed' | 'skipped';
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
  skipped: [['skip', 'queued', 'skipped']],
};

/** Попытка шага сценария от `step.started` до `step.ended` по машине шага. */
function step(
  add: Add,
  unitId: string,
  defId: string,
  round: number,
  end: End,
  reason: string = end,
) {
  const stepId = newId();
  const kind = FEATURE.steps.find((s) => s.id === defId)?.kind ?? defId;
  add('step.started', {
    stepId,
    unitId,
    stepKind: kind,
    stepDefId: defId,
    round,
    scenario: created.scenario,
    budgetMs: 0,
  });
  for (const [event, from, to] of EVENTS[end]) add('step.transition', { stepId, event, from, to });
  add('step.ended', { stepId, outcome: end, basis: 'core', reason });
  return stepId;
}

/** Единица прошла всё до финальной проверки: ревью чистое, правка пропущена. */
function upToGate(add: Add, u: string): void {
  add('task.created', created);
  add('task.transition', { taskId: TASK, event: 'launch', from: 'draft', to: 'running' });
  unitOf(add, u);
  for (const id of ['intake', 'plan', 'work', 'review']) step(add, u, id, 0, 'done');
  step(add, u, 'fix', 0, 'skipped', 'review-clean: no blocking findings');
}

const RED = `gate-red: compose-refused: ${LINT.code} ${LINT.subject}`;
const decide = (state: TaskFoldState) =>
  decideNext({ state, scenario: FEATURE, workNowMs: 0, live: {} }).action;

describe('decideNext after a gate-red final gate (ts-s-01d)', () => {
  it('no fix since the red: the fix step starts at the next fix round', () => {
    const u = newId();
    const state = fold((add) => {
      upToGate(add, u);
      step(add, u, 'final-gate', 0, 'failed', RED);
    });
    expect(decide(state)).toEqual({
      kind: 'start-step',
      unitId: u,
      stepDefId: 'fix',
      round: 1,
      why: 'fix',
    });
  });

  it('a fix done after the red: the gate starts its next round (why red)', () => {
    const u = newId();
    const state = fold((add) => {
      upToGate(add, u);
      step(add, u, 'final-gate', 0, 'failed', RED);
      step(add, u, 'fix', 1, 'done');
      step(add, u, 'review', 1, 'done');
      step(add, u, 'fix', 1, 'skipped', 'review-clean: no blocking findings');
    });
    expect(decide(state)).toEqual({
      kind: 'start-step',
      unitId: u,
      stepDefId: 'final-gate',
      round: 1,
      why: 'red',
    });
  });

  it('the gate round past the cap: point 6 is raised before any fix runs, keyed by the gate round', () => {
    const u = newId();
    const state = fold((add) => {
      upToGate(add, u);
      for (let r = 0; r <= 2; r += 1) {
        step(add, u, 'final-gate', r, 'failed', RED);
        if (r === 2) continue;
        step(add, u, 'fix', r + 1, 'done');
        step(add, u, 'review', r + 1, 'done');
        step(add, u, 'fix', r + 1, 'skipped', 'review-clean: no blocking findings');
      }
    });
    expect(decide(state)).toMatchObject({
      kind: 'raise',
      point: 6,
      dedupe: `round-cap:${u}:final-gate:3`,
    });
  });

  it('a plain failure of the gate (not gate-red) keeps the old route: the unit closes', () => {
    const u = newId();
    const state = fold((add) => {
      upToGate(add, u);
      step(add, u, 'final-gate', 0, 'failed', 'hook: compose-refused unit stop');
    });
    expect(decide(state)).toMatchObject({ kind: 'end-unit', event: 'close' });
  });
});

describe('gateRedReason / gateRedItems / fixFor', () => {
  const plain = (role?: string) => {
    const u = newId();
    return {
      u,
      state: fold((add) => {
        add('task.created', created);
        unitOf(add, u, role);
      }),
    };
  };

  it('a code-remedied red with a fix step: the reason names the hook code and every condition', () => {
    const { u, state } = plain();
    expect(gateRedReason(state, FEATURE, u, { code: 'compose-refused', unmet: [LINT] })).toBe(RED);
  });

  it('environment only, no conditions, no fix step, or an integration unit: null (the old red round)', () => {
    const { u, state } = plain();
    expect(ENV_ONLY_UNMET.has('service-env')).toBe(true);
    expect(codeRemedies([ENV])).toBe(false);
    expect(codeRemedies(undefined)).toBe(false);
    expect(codeRemedies([ENV, LINT])).toBe(true);
    expect(gateRedReason(state, FEATURE, u, { code: 'c', unmet: [ENV] })).toBeNull();
    expect(gateRedReason(state, FEATURE, u, { code: 'c' })).toBeNull();
    expect(gateRedReason(state, NO_FIX, u, { code: 'c', unmet: [LINT] })).toBeNull();
    const integration = plain('integrate');
    expect(fixFor(integration.state, FEATURE, integration.u)).toBeNull();
    expect(fixFor(state, FEATURE, u)?.id).toBe('fix');
    expect(
      gateRedReason(integration.state, FEATURE, integration.u, { code: 'c', unmet: [LINT] }),
    ).toBeNull();
  });

  it('a red in a file of a parallel or started mate (split-conflict) is no fix route: null alone, a fix with another red', () => {
    const { u, state } = plain();
    const conflict = {
      code: 'split-conflict',
      subject: 'go:vet:. (defect: x) in main.go; owned by b',
    };
    expect(ENV_ONLY_UNMET.has('split-conflict')).toBe(true);
    expect(codeRemedies([conflict, conflict])).toBe(false);
    expect(
      gateRedReason(state, FEATURE, u, { code: 'compose-refused', unmet: [conflict] }),
    ).toBeNull();
    expect(codeRemedies([conflict, LINT])).toBe(true);
  });

  it('long lists keep within the reason limit with a +N more tail; the parser reads it back', () => {
    const { u, state } = plain();
    const many = Array.from({ length: 60 }, (_, i) => ({
      code: 'red-unchanged',
      subject: `js:lint:pkg-${i}; with a semicolon (defect: ${'x'.repeat(30)})`,
    }));
    const reason = gateRedReason(state, FEATURE, u, { code: 'compose-refused', unmet: many })!;
    expect(reason.length).toBeLessThanOrEqual(2000);
    const tail = /\+(\d+) more$/.exec(reason);
    expect(tail).not.toBeNull();
    const { items, more } = gateRedItems(reason);
    expect(more).toBe(Number(tail![1]));
    expect(items.length + more).toBe(60);
    expect(items[0]).toEqual({
      code: 'red-unchanged',
      subject: `js:lint:pkg-0, with a semicolon (defect: ${'x'.repeat(30)})`,
    });
    expect(gateRedItems(RED)).toEqual({ items: [LINT], more: 0 });
    expect(gateRedItems(undefined)).toEqual({ items: [], more: 0 });
  });
});

describe('decideNext after a publish refusal remedied by a step (be-m-01e)', () => {
  /** Проверка сдана, публикация отказала; дальше — что сдано после отказа. */
  const refused = (u: string, add: Add, next: string) => {
    upToGate(add, u);
    step(add, u, 'final-gate', 0, 'done');
    add('unit.transition', { unitId: u, event: 'ready', from: 'running', to: 'ready-to-publish' });
    step(add, u, 'publish', 0, 'failed', `publish-refused: ${next}: requirements R7 — no change`);
  };

  it('a fix done after the refusal (then review, fix skipped clean): the final gate runs first, round 1, why stale', () => {
    const u = newId();
    const state = fold((add) => {
      refused(u, add, 'fix-step');
      step(add, u, 'fix', 1, 'done');
      step(add, u, 'review', 1, 'done');
      step(add, u, 'fix', 1, 'skipped', 'review-clean: no blocking findings');
    });
    expect(decide(state)).toEqual({
      kind: 'start-step',
      unitId: u,
      stepDefId: 'final-gate',
      round: 1,
      why: 'stale',
    });
  });

  it('the gate already ran after that fix: publish retries (no second gate round)', () => {
    const u = newId();
    const state = fold((add) => {
      refused(u, add, 'fix-step');
      step(add, u, 'fix', 1, 'done');
      step(add, u, 'review', 1, 'done');
      step(add, u, 'fix', 1, 'skipped', 'review-clean: no blocking findings');
      step(add, u, 'final-gate', 1, 'done');
    });
    expect(decide(state)).toEqual({
      kind: 'start-step',
      unitId: u,
      stepDefId: 'publish',
      round: 1,
      why: 'retry',
    });
  });

  it('a remedy that changes no tree (a review only): publish retries at once', () => {
    const u = newId();
    const state = fold((add) => {
      refused(u, add, 'ask');
      step(add, u, 'review', 1, 'done');
      step(add, u, 'fix', 1, 'skipped', 'review-clean: no blocking findings');
    });
    expect(decide(state)).toEqual({
      kind: 'start-step',
      unitId: u,
      stepDefId: 'publish',
      round: 1,
      why: 'retry',
    });
  });
});

describe('staleBy judges the last done attempt, a later skip does not hide it', () => {
  const by = (state: TaskFoldState, u: string, defId: string) => {
    const view = unitView(state, u);
    const def = FEATURE.steps.find((d) => d.id === defId)!;
    return staleBy(view, FEATURE, def, latest(view, defId)!);
  };

  it('a fix done after a done gate, then review and fix skipped clean: the gate reruns, round 1, why stale', () => {
    const u = newId();
    const state = fold((add) => {
      upToGate(add, u);
      step(add, u, 'final-gate', 0, 'done');
      step(add, u, 'fix', 1, 'done');
      step(add, u, 'review', 1, 'done');
      step(add, u, 'fix', 1, 'skipped', 'review-clean: no blocking findings');
    });
    expect(by(state, u, 'final-gate')).toBe('fix');
    expect(decide(state)).toEqual({
      kind: 'start-step',
      unitId: u,
      stepDefId: 'final-gate',
      round: 1,
      why: 'stale',
    });
  });

  it('an answer done after the gate, then a skipped answer: the gate is stale by the answer', () => {
    const u = newId();
    const state = fold((add) => {
      upToGate(add, u);
      step(add, u, 'final-gate', 0, 'done');
      step(add, u, 'publish', 0, 'done');
      step(add, u, 'answer-reviewers', 0, 'done');
      step(add, u, 'answer-reviewers', 1, 'skipped', 'no-threads');
    });
    expect(by(state, u, 'final-gate')).toBe('answer-reviewers');
  });

  it('a fix done after the review, then a skipped fix: the review is stale by the fix', () => {
    const u = newId();
    const state = fold((add) => {
      add('task.created', created);
      unitOf(add, u);
      for (const id of ['intake', 'plan', 'work', 'review']) step(add, u, id, 0, 'done');
      step(add, u, 'fix', 0, 'done');
      step(add, u, 'fix', 1, 'skipped', 'review-clean: no blocking findings');
    });
    expect(by(state, u, 'review')).toBe('fix');
  });

  it('nothing done after the attempt (only skips): not stale', () => {
    const u = newId();
    const state = fold((add) => {
      upToGate(add, u);
      step(add, u, 'final-gate', 0, 'done');
      step(add, u, 'fix', 1, 'skipped', 'review-clean: no blocking findings');
    });
    expect(by(state, u, 'final-gate')).toBeNull();
  });

  it('a publish refusal remedied by work (not a gate dependency): the gate reruns before publish', () => {
    const u = newId();
    const state = fold((add) => {
      upToGate(add, u);
      step(add, u, 'final-gate', 0, 'done');
      add('unit.transition', {
        unitId: u,
        event: 'ready',
        from: 'running',
        to: 'ready-to-publish',
      });
      step(
        add,
        u,
        'publish',
        0,
        'failed',
        'publish-refused: fix-step: requirements R7 — no change',
      );
      step(add, u, 'work', 1, 'done');
      step(add, u, 'review', 1, 'done');
      step(add, u, 'fix', 1, 'skipped', 'review-clean: no blocking findings');
    });
    expect(by(state, u, 'final-gate')).toBeNull();
    expect(decide(state)).toEqual({
      kind: 'start-step',
      unitId: u,
      stepDefId: 'final-gate',
      round: 1,
      why: 'stale',
    });
  });
});
