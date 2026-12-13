import type { JournalKind, JournalLine } from '@agentdeck/contracts/core/journal';
import { describe, expect, it } from 'vitest';
import { initialState, reduce } from '../../journal/reduce/reduce.ts';
import type { TaskFoldState } from '../../journal/reduce/reduce.types.ts';
import { newId } from '../../lib/ids/uuidv7.ts';
import { failureOf } from './routing-facts.ts';

/**
 * Признак `step.ended.byHuman` (этап 18, F-23/F-61) идёт по настоящему пути: строка журнала →
 * свёртка кладёт его в запись шага → `failureOf` судит провал делегата. Запись шага не собрана
 * руками: теряющая поле свёртка оставила бы стоп человека провалом делегата.
 */

const TASK = newId();
const BOOT = newId();
const UNIT = newId();
const STEP = newId();
const SESSION = newId();
const SCEN = { id: 'feature', version: 1 };

function line(seq: number, kind: JournalKind, data: unknown): JournalLine {
  return {
    v: 1,
    seq,
    at: 1_000 + seq,
    mono: seq * 10,
    bootId: BOOT,
    taskId: TASK,
    kind,
    actor: 'core',
    data,
  } as JournalLine;
}

/** Шаг делегата: сеанс был, шаг закончен неудачей с заданной причиной и признаком. */
function journalOf(ended: { reason: string; byHuman?: boolean }): JournalLine[] {
  return [
    line(1, 'task.created', {
      title: 't',
      repos: [],
      build: 'b',
      scenario: SCEN,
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
    }),
    line(2, 'task.transition', { taskId: TASK, event: 'launch', from: 'draft', to: 'running' }),
    line(3, 'unit.created', {
      unitId: UNIT,
      name: 'api',
      repoKey: 'r1',
      branch: 'agentdeck/x',
      ownedPaths: ['src/**'],
      after: [],
      contract: true,
      splitId: null,
    }),
    line(4, 'step.started', {
      stepId: STEP,
      unitId: UNIT,
      stepKind: 'work',
      stepDefId: 'work',
      round: 0,
      scenario: SCEN,
      budgetMs: 60_000,
    }),
    line(5, 'step.transition', { stepId: STEP, event: 'start', from: 'queued', to: 'running' }),
    line(6, 'session.started', {
      sessionId: SESSION,
      stepId: STEP,
      adapter: 'claude',
      route: { kind: 'api-key', id: 'api-key:endpoint:own' },
      modelAsked: null,
      modelServed: null,
      hostPid: 1,
      hostStart: 'x',
      cliPid: null,
      cliStart: null,
    }),
    line(7, 'step.transition', { stepId: STEP, event: 'fail', from: 'running', to: 'failed' }),
    line(8, 'step.ended', { stepId: STEP, outcome: 'failed', basis: 'core', ...ended }),
  ];
}

function judged(ended: { reason: string; byHuman?: boolean }) {
  const lines = journalOf(ended);
  const state: TaskFoldState = lines.reduce(reduce, initialState(TASK));
  const rec = state.steps[STEP];
  if (!rec) throw new Error('step missing');
  const tiers = new Map([[STEP, { adapter: 'claude', delegated: true }]]);
  return { state, rec, cause: failureOf(state, STEP, rec, tiers, lines) };
}

describe('stage 18 F-23/F-61: the human-stop flag survives the fold', () => {
  it('step.ended {byHuman: true} with a reason without the tail is stored on the step and is no delegated failure', () => {
    const { state, rec, cause } = judged({ reason: 'stopped: login lost', byHuman: true });
    expect(state.anomalies).toEqual([]);
    expect(rec.byHuman).toBe(true);
    expect(cause).toBeNull();
  });

  it('without the flag the same reason is the delegate failure, and the record carries no byHuman key', () => {
    const { rec, cause } = judged({ reason: 'stopped: login lost' });
    expect(rec).not.toHaveProperty('byHuman');
    expect(cause).toMatchObject({ stepId: STEP, why: 'delegated-failure' });
  });

  it('byHuman: false keeps the delegate failure even under a reason that ends «human stop»', () => {
    const { rec, cause } = judged({
      reason: 'budget: spent 1 of 2 ms, human stop',
      byHuman: false,
    });
    expect(rec.byHuman).toBe(false);
    expect(cause).toMatchObject({ why: 'delegated-failure' });
  });
});
