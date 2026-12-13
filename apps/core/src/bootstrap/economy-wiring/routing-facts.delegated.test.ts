import type { JournalLine } from '@agentdeck/contracts/core/journal';
import type { StepDef } from '@agentdeck/contracts/core/scenario';
import { describe, expect, it } from 'vitest';
import { initialState } from '../../journal/reduce/reduce.ts';
import type {
  SessionRecord,
  StepRecord,
  TaskFoldState,
} from '../../journal/reduce/reduce.types.ts';
import { failureOf, routingFacts, tierByStep } from './routing-facts.ts';

/**
 * Сессии делегата в фактах маршрута (этап 18, F-43/F-222/F-119): начатая задача держит свой плановый
 * маршрут при любом порядке сессий, а `delegated-failure` — только провал самого делегата, не стоп
 * человеком и не отказ до сеанса. Судится настоящий `routingFacts` / `failureOf` над свёрткой.
 */

const stepRec = (over: Partial<StepRecord> = {}): StepRecord =>
  ({
    state: 'done',
    unitId: null,
    stepKind: 'work',
    stepDefId: 'work',
    round: 0,
    startedSeq: 1,
    budgetMs: 1,
    workAtStart: 0,
    extensions: 0,
    reminders: 0,
    remindedTurns: [],
    stops: [],
    ...over,
  }) as unknown as StepRecord;

const sessionOn = (
  stepId: string,
  adapter: string,
  route: { kind: string; id: string },
): SessionRecord => ({ state: 'ended', stepId, adapter, route }) as unknown as SessionRecord;

const GATEWAY = { kind: 'gateway', id: 'gateway:corp' };
const OWN = { kind: 'local', id: 'local:own' };
const CODEX = { kind: 'cli-login', id: 'cli-login:codex' };

const stateOf = (
  steps: Record<string, StepRecord>,
  sessions: Record<string, SessionRecord>,
): TaskFoldState => ({
  ...initialState('0190a000-0000-7000-8000-0000000000ff'),
  steps,
  sessions,
});

const tierLine = (
  stepId: string,
  output: Record<string, unknown>,
  numbers: Record<string, number> = {},
): JournalLine =>
  ({
    kind: 'decision',
    stepId,
    seq: 1,
    data: { class: 'tier', output, numbers },
  }) as unknown as JournalLine;

const WORK = { stepId: null, unitId: null, def: { id: 'work', kind: 'work' } as StepDef };

describe('stage 18 F-43 / F-222: the planned route survives the delegate sessions', () => {
  it('second review, work on a gateway, delegate: the next work step is judged on the gateway, not on the delegate route', () => {
    const state = stateOf(
      { xr: stepRec(), w: stepRec(), d: stepRec() },
      {
        s1: sessionOn('xr', 'codex', CODEX),
        s2: sessionOn('w', 'claude', GATEWAY),
        s3: sessionOn('d', 'claude', OWN),
      },
    );
    const lines = [
      tierLine('xr', { adapter: 'codex', delegated: false }, { avoided: 0 }),
      tierLine('d', { adapter: 'claude', delegated: true }),
    ];
    expect(routingFacts(state, lines, WORK).startedOn).toEqual({
      adapter: 'claude',
      route: GATEWAY,
    });
  });

  it('only the delegate and second-review sessions exist: no planned route yet — the choice is as at launch (started: false)', () => {
    const state = stateOf(
      { xr: stepRec(), d: stepRec() },
      { s1: sessionOn('xr', 'codex', CODEX), s3: sessionOn('d', 'claude', OWN) },
    );
    const lines = [
      tierLine('xr', { adapter: 'codex' }, { avoided: 0 }),
      tierLine('d', { adapter: 'claude', delegated: true }),
    ];
    const got = routingFacts(state, lines, { ...WORK, def: { ...WORK.def, crossOf: undefined } });
    expect(got.started).toBe(false);
    expect(got.startedOn).toBeUndefined();
  });
});

describe('stage 18 F-135: a second review with no session of its own is judged as at launch, with or without a delegate', () => {
  const CROSS = {
    stepId: 'xr2',
    unitId: null,
    def: { id: 'review-2', kind: 'review', crossOf: 'review' } as StepDef,
  };
  const leadSession = { s1: sessionOn('w', 'claude', GATEWAY) };
  const judged = [tierLine('xr2', { adapter: 'codex', delegated: false }, { avoided: 0 })];

  it.each([
    ['lead session only, the review already judged', {}, judged],
    ['lead session only, the review judged for the first time', {}, []],
    [
      'lead session and a delegate session',
      { s3: sessionOn('d', 'claude', OWN) },
      [...judged, tierLine('d', { adapter: 'claude', delegated: true })],
    ],
  ])('%s: started false, no startedOn', (_name, extra, lines) => {
    const state = stateOf(
      { w: stepRec(), xr2: stepRec(), d: stepRec() },
      { ...leadSession, ...extra },
    );
    const got = routingFacts(state, lines, CROSS);
    expect(got.started).toBe(false);
    expect(got.startedOn).toBeUndefined();
  });

  it('an earlier session of the second review keeps its own CLI', () => {
    const state = stateOf(
      { w: stepRec(), xr: stepRec(), xr2: stepRec() },
      // Сессия второго ревью раньше сессии работы: правки идут за работой, второе ревью — за своим CLI.
      { s2: sessionOn('xr', 'codex', CODEX), ...leadSession },
    );
    const lines = [tierLine('xr', { adapter: 'codex' }, { avoided: 0 }), ...judged];
    expect(routingFacts(state, lines, CROSS).startedOn).toEqual({
      adapter: 'codex',
      route: CODEX,
    });
  });
});

describe('stage 18 F-119: delegated-failure is the delegate own failure only', () => {
  const tiers = (stepId: string) => tierByStep([tierLine(stepId, { delegated: true })]);
  const failed = (reason: string, withSession: boolean) => {
    const rec = stepRec({ outcome: 'failed', reason } as Partial<StepRecord>);
    const state = stateOf({ d: rec }, withSession ? { s: sessionOn('d', 'claude', OWN) } : {});
    const ended = { kind: 'step.ended', seq: 7, data: { stepId: 'd' } } as unknown as JournalLine;
    return failureOf(state, 'd', rec, tiers('d'), [ended]);
  };

  it('a delegate that ran and ended without an outcome is a delegated failure', () => {
    expect(failed('no-outcome: no outcome', true)).toMatchObject({ why: 'delegated-failure' });
  });

  it('a human stop of the delegate step is not its failure', () => {
    expect(failed('budget: human stop', true)).toBeNull();
    expect(failed('budget: route cli-login:x exhausted, human stop', true)).toBeNull();
  });

  it('a refusal before any session (hook, brief, launch) is not the delegate failure either', () => {
    expect(failed('hook: refused', false)).toBeNull();
  });

  // F-149: «human stop» признаётся только хвостом причины — слова внутри постороннего текста
  // (имя единицы плана, текст ошибки хода, вывод крючка) провал делегата не прячут.
  it('the words «human stop» inside a foreign text keep the delegate failure', () => {
    expect(failed('stopped: forged-publish: fix human stop button', true)).toMatchObject({
      why: 'delegated-failure',
    });
    expect(
      failed('no-route: session ended after a failed turn: tool error: human stop', true),
    ).toMatchObject({ why: 'delegated-failure' });
  });

  // Явный признак `step.ended.byHuman` решает раньше хвоста причины; хвост — только у записей без него.
  it('the explicit byHuman flag decides: a human stop without the tail is released, a flagless text with the tail too', () => {
    const flagged = (reason: string, byHuman: boolean | undefined) => {
      const rec = stepRec({ outcome: 'failed', reason, byHuman } as Partial<StepRecord>);
      const state = stateOf({ d: rec }, { s: sessionOn('d', 'claude', OWN) });
      const ended = { kind: 'step.ended', seq: 7, data: { stepId: 'd' } } as unknown as JournalLine;
      return failureOf(state, 'd', rec, tiers('d'), [ended]);
    };
    expect(flagged('budget: spent 60001 of 60000 ms', true)).toBeNull();
    expect(flagged('whatever the producer wrote', true)).toBeNull();
    expect(flagged('stopped: fix human stop button', true)).toBeNull();
    expect(flagged('budget: spent 1 of 2 ms, human stop', false)).toMatchObject({
      why: 'delegated-failure',
    });
    expect(flagged('budget: spent 1 of 2 ms, human stop', undefined)).toBeNull();
    expect(flagged('no-outcome: no outcome', undefined)).toMatchObject({
      why: 'delegated-failure',
    });
  });

  it('every real human-stop reason still releases the delegate', () => {
    expect(failed('stopped: login lost, human stop', true)).toBeNull();
    expect(failed('budget: spent 60001 of 60000 ms, human stop', true)).toBeNull();
    expect(failed('budget: spent 110 of 100 tokens, human stop', true)).toBeNull();
  });
});
