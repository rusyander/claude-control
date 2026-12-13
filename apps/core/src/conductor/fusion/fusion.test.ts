import { describe, expect, it } from 'vitest';
import type { Scenario } from '@agentdeck/contracts/core/scenario';
import type { StepDoneCall } from '@agentdeck/contracts/core/model-tools';
import type { TaskFoldState } from '../../journal/reduce/reduce.types.ts';
import type { ContourPolicy } from '../../policy/resolve/resolve.types.ts';
import { presetStep } from '../scenario/presets.ts';
import {
  candidateIssuesOf,
  fusionCandidatesOf,
  fusionDefId,
  fusionJudgedOf,
  fusionPlannersOf,
  fusionSkipOf,
  fusionSlotOf,
  isFusionJudge,
  judgeIssuesOf,
  planHashOf,
  withFusion,
} from './index.ts';

/**
 * Слияние планов (этап 18, P229) — чистые части: производные шаги кандидатов, планировщики слотов,
 * пропуск слота, кандидаты судьи из свёртки и суд вызова `step_done` кандидата и судьи.
 */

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
const CODEX = {
  adapter: 'codex',
  route: { kind: 'cli-login' as const, id: 'codex-login' },
  modelPattern: 'gpt-codex',
  roles: ['plan' as const],
};
const GEMINI = {
  adapter: 'gemini',
  route: { kind: 'cli-login' as const, id: 'gemini-login' },
  modelPattern: 'gemini-pro',
  roles: ['plan' as const, 'mechanical' as const],
};
const DELEGATE = {
  adapter: 'qwen',
  route: { kind: 'local' as const, id: 'local:own' },
  modelPattern: 'qwen-small',
  roles: ['mechanical' as const],
};
const D_PLAN = { ...D, roles: ['plan' as const] };

const UNIT0 = '01920000-0000-7000-8000-0000000000a0';
const S1 = '01920000-0000-7000-8000-0000000000c1';
const S2 = '01920000-0000-7000-8000-0000000000c2';
const S3 = '01920000-0000-7000-8000-0000000000c3';

const scenario = (): Scenario => ({
  id: 'lead',
  version: 1,
  title: 't',
  steps: [
    presetStep('intake', 'intake', 'Разбор', []),
    presetStep('plan', 'plan', 'План', ['intake']),
    presetStep('work', 'work', 'Работа', ['plan']),
  ],
});

type Opts = {
  fusion?: boolean;
  routes?: unknown[];
  cls?: 'S' | 'M' | 'L' | 'XL' | null;
  steps?: TaskFoldState['steps'];
  sessions?: TaskFoldState['sessions'];
  overrides?: TaskFoldState['overrides'];
  units?: TaskFoldState['units'];
  d?: string | null;
};

function state(o: Opts = {}): TaskFoldState {
  return {
    taskId: 't1',
    created: {
      ...(o.d === null ? {} : { defaultAdapter: o.d ?? 'claude' }),
      allowedRoutes: o.routes ?? [D, QWEN, CODEX, GEMINI],
      repos: [{ repoKey: 'r1', path: '/r', baseRef: 'main' }],
      lead: { profile: 'balanced', ...(o.fusion === false ? {} : { fusion: true }) },
    },
    lead: { card: null, taskClass: o.cls === null ? null : { class: o.cls ?? 'L', seq: 1 } },
    units: o.units ?? {},
    steps: o.steps ?? {},
    sessions: o.sessions ?? {},
    overrides: o.overrides ?? [],
  } as unknown as TaskFoldState;
}

const units = (tag: string): NonNullable<StepDoneCall['units']> => [
  { name: `api-${tag}`, ownedPaths: ['src/**'] },
  { name: `lib-${tag}`, ownedPaths: ['lib/**'], deps: [`api-${tag}`] },
];

function step(
  defId: string,
  st: string,
  seq: number,
  claimUnits?: NonNullable<StepDoneCall['units']>,
  reason?: string,
) {
  return {
    stepDefId: defId,
    state: st,
    unitId: UNIT0,
    stepKind: 'plan',
    round: 0,
    startedSeq: seq,
    ...(reason ? { reason } : {}),
    ...(claimUnits
      ? {
          claim: {
            seq: seq + 1,
            call: {
              stepId: 'x',
              outcome: 'done',
              requirements: [],
              summary: 's',
              units: claimUnits,
            },
          },
        }
      : {}),
  } as unknown as TaskFoldState['steps'][string];
}

const session = (stepId: string, adapter: string, routeId: string, kind: string, model: string) =>
  ({
    stepId,
    adapter,
    route: { kind, id: routeId },
    modelAsked: model,
    modelServed: null,
  }) as unknown as TaskFoldState['sessions'][string];

const call = (more: Partial<StepDoneCall>): StepDoneCall =>
  ({ stepId: 'x', outcome: 'done', requirements: [], summary: 's', ...more }) as StepDoneCall;

describe('stage 18 P229a: candidate step definitions', () => {
  it('P229 off: a task not pinned with fusion sees the very same scenario object', () => {
    const sc = scenario();
    expect(withFusion(sc, state({ fusion: false }))).toBe(sc);
  });

  it('P229a pinned: one read-only candidate per planner before the plan; the plan waits for them', () => {
    const sc = withFusion(scenario(), state());
    const ids = sc.steps.map((d) => d.id);
    expect(ids).toEqual([
      'intake',
      'plan',
      'work',
      'plan-fusion-1',
      'plan-fusion-2',
      'plan-fusion-3',
    ]);
    const plan = sc.steps.find((d) => d.id === 'plan')!;
    expect(plan.after).toEqual(['intake', 'plan-fusion-1', 'plan-fusion-2', 'plan-fusion-3']);
    const c1 = sc.steps.find((d) => d.id === 'plan-fusion-1')!;
    expect(c1).toMatchObject({
      kind: 'plan',
      after: ['intake'],
      roundCap: 0,
      budget: { minutes: 20 },
      overBudget: 'stop',
      onlyFor: ['L', 'XL'],
      checks: { mid: 'none', required: [] },
    });
    expect(c1.knowledge.text).toMatch(/CANDIDATE plan/);
    expect(c1.model.routes).toBeUndefined();
  });

  it('P229a slots: D login and delegate-only triples are never planners; at most three; no D named, no fusion', () => {
    expect(fusionPlannersOf(state({ routes: [D, DELEGATE, QWEN] })).map((p) => p.label)).toEqual([
      'C1',
    ]);
    expect(
      fusionPlannersOf(state({ routes: [D, D_PLAN, QWEN] })).map((p) => p.route.adapter),
    ).toEqual(['qwen']);
    const many = [D, QWEN, CODEX, GEMINI, { ...QWEN, modelPattern: 'other' }];
    expect(fusionPlannersOf(state({ routes: many }))).toHaveLength(3);
    expect(fusionPlannersOf(state({ d: null }))).toEqual([]);
    const sc = scenario();
    expect(withFusion(sc, state({ routes: [D, DELEGATE] }))).toBe(sc);
  });

  it('F-84 a split point of kind split is no fusion target: the scenario stays the same object, nobody judges', () => {
    const sc = scenario();
    sc.steps[1] = presetStep('plan', 'split', 'Деление', ['intake']);
    expect(withFusion(sc, state())).toBe(sc);
    expect(isFusionJudge(sc, state(), 'plan')).toBe(false);
  });

  it('F-45 the D of the step judge (set-cli default over task.created) decides whose login is no planner', () => {
    const routes = [D, CODEX, QWEN];
    const adapters = (s: TaskFoldState) => fusionPlannersOf(s).map((p) => p.route.adapter);
    expect(adapters(state({ routes }))).toEqual(['codex', 'qwen']);
    const setDefault = {
      seq: 1,
      scope: 'task' as const,
      scopeId: 't1',
      field: 'defaultAdapter' as const,
      value: 'codex',
      timing: 'now' as const,
    };
    expect(adapters(state({ routes, overrides: [setDefault] }))).toEqual(['qwen']);
  });

  it('P229a slot ids parse by characters; an authored step with a fusion id stops the derivation', () => {
    expect(fusionSlotOf('plan-fusion-2')).toBe(2);
    expect(fusionSlotOf('plan-fusion-0')).toBeNull();
    expect(fusionSlotOf('plan-fusion-12')).toBeNull();
    expect(fusionSlotOf('plan')).toBeNull();
    const sc = scenario();
    sc.steps.push(presetStep('plan-fusion-1', 'work', 'x', []));
    expect(withFusion(sc, state())).toBe(sc);
  });

  it('P229b the judge is the plan split point of a pinned task, never a candidate', () => {
    const sc = withFusion(scenario(), state());
    expect(isFusionJudge(sc, state(), 'plan')).toBe(true);
    expect(isFusionJudge(sc, state(), 'plan-fusion-1')).toBe(false);
    expect(isFusionJudge(sc, state({ fusion: false }), 'plan')).toBe(false);
  });
});

describe('stage 18 P229a: slot skip', () => {
  const def = (k: number) =>
    withFusion(scenario(), state()).steps.find((d) => d.id === fusionDefId(k))!;

  it('P229a class L runs; M and an undecided class skip with the class named', () => {
    expect(fusionSkipOf(state(), def(1), undefined)).toBeNull();
    expect(fusionSkipOf(state({ cls: 'XL' }), def(1), undefined)).toBeNull();
    expect(fusionSkipOf(state({ cls: 'M' }), def(1), undefined)).toMatch(
      /^fusion: task class M: candidate plans run only for L, XL/,
    );
    expect(fusionSkipOf(state({ cls: null }), def(1), undefined)).toMatch(
      /^fusion: task class not decided/,
    );
  });

  it('P229a a human pin skips; a slot past the planners skips; a required contour with its gateway down skips', () => {
    const pin = [
      { seq: 5, field: 'adapter', scope: 'task', scopeId: 't1', value: 'claude' },
    ] as unknown as TaskFoldState['overrides'];
    expect(fusionSkipOf(state({ overrides: pin }), def(1), undefined)).toMatch(
      /human pinned adapter claude/,
    );
    expect(fusionSkipOf(state({ routes: [D, QWEN] }), def(3), undefined)).toMatch(
      /no planner for slot 3/,
    );
    const down = { mode: 'required', gateway: 'down', contourId: 'c1' } as unknown as ContourPolicy;
    expect(fusionSkipOf(state(), def(2), down)).toMatch(
      /^fusion: planner codex\/cli-login:codex-login\/gpt-codex: contour c1 is required and its gateway is down/,
    );
  });

  it('P229a not a candidate: no opinion', () => {
    const plan = scenario().steps[1]!;
    expect(fusionSkipOf(state(), plan, undefined)).toBeNull();
  });
});

describe('stage 18 P229b: candidates from the fold', () => {
  it('P229b proposed carry their session route and plan hash; failed and skipped name why; not started is pending', () => {
    const s = state({
      steps: {
        [S1]: step('plan-fusion-1', 'done', 10, units('a')),
        [S2]: step('plan-fusion-2', 'failed', 20, undefined, 'no-route: window closed'),
      },
      sessions: { x1: session(S1, 'qwen', 'local:own', 'local', 'qwen-coder') },
    });
    const got = fusionCandidatesOf(s);
    expect(got.proposed).toEqual([
      {
        label: 'C1',
        slot: 1,
        stepId: S1,
        adapter: 'qwen',
        route: { kind: 'local', id: 'local:own' },
        model: 'qwen-coder',
        planHash: planHashOf(units('a')),
        units: units('a'),
      },
    ]);
    expect(got.failed).toEqual([
      { label: 'C2', slot: 2, stepId: S2, reason: 'failed: no-route: window closed' },
    ]);
    expect(got.pending).toEqual([3]);
  });

  it('F-120 a candidate that said partial or blocked is a failure naming it, never an equal plan', () => {
    for (const outcome of ['partial', 'blocked'] as const) {
      const done = step('plan-fusion-1', 'done', 10, units('a')) as unknown as {
        claim: { call: { outcome: string } };
      };
      done.claim.call.outcome = outcome;
      const got = fusionCandidatesOf(
        state({ steps: { [S1]: done as unknown as TaskFoldState['steps'][string] } }),
      );
      expect(got.proposed).toEqual([]);
      expect(got.failed).toEqual([
        {
          label: 'C1',
          slot: 1,
          stepId: S1,
          reason: `the candidate said ${outcome}, not a finished plan`,
        },
      ]);
    }
  });

  it('P229c the latest attempt of a slot decides', () => {
    const s = state({
      steps: {
        [S1]: step('plan-fusion-1', 'failed', 10, undefined, 'x'),
        [S3]: step('plan-fusion-1', 'done', 30, units('b')),
      },
    });
    expect(fusionCandidatesOf(s).proposed.map((p) => p.stepId)).toEqual([S3]);
  });

  it('P229a an attempt of a slot inside a piece of the split is never a candidate, even when it is the latest', () => {
    const PIECE = '01920000-0000-7000-8000-0000000000b1';
    const inPiece = { ...step('plan-fusion-1', 'done', 50, units('piece')), unitId: PIECE };
    const s = state({
      units: {
        [UNIT0]: { splitId: null },
        [PIECE]: { splitId: '01920000-0000-7000-8000-0000000000d1' },
      } as unknown as TaskFoldState['units'],
      steps: {
        [S1]: step('plan-fusion-1', 'done', 10, units('a')),
        [S2]: inPiece as unknown as TaskFoldState['steps'][string],
      },
    });
    const got = fusionCandidatesOf(s);
    expect(got.proposed.map((p) => [p.stepId, p.planHash])).toEqual([[S1, planHashOf(units('a'))]]);
    // Слот, у которого есть только попытка в куске, для судьи не начат.
    const onlyPiece = state({
      units: s.units,
      steps: { [S2]: inPiece as unknown as TaskFoldState['steps'][string] },
    });
    expect(fusionCandidatesOf(onlyPiece)).toMatchObject({ proposed: [], failed: [] });
  });
});

describe('stage 18 P229b: step_done of a candidate and of the judge', () => {
  const two = () =>
    fusionCandidatesOf(
      state({
        steps: {
          [S1]: step('plan-fusion-1', 'done', 10, units('a')),
          [S2]: step('plan-fusion-2', 'done', 20, units('b')),
        },
      }),
    );

  it('P229a a candidate sends units only', () => {
    expect(candidateIssuesOf(call({ units: units('a') }))).toEqual([]);
    expect(candidateIssuesOf(call({}))).toEqual([
      'fusion-candidate: a candidate plan names its units in step_done.units',
    ]);
    expect(
      candidateIssuesOf(
        call({
          units: units('a'),
          extracted: [] as never,
          fusion: { verdict: 'own', reasons: ['r'] },
        }),
      ),
    ).toEqual([
      'fusion-candidate: field extracted is not for a candidate plan; send units only',
      'fusion-candidate: field fusion is not for a candidate plan; send units only',
    ]);
  });

  it('P229b a judge with units and candidates must name its verdict', () => {
    expect(judgeIssuesOf(call({ units: units('x') }), two())[0]).toMatch(
      /^fusion-verdict-missing: candidate plans C1, C2/,
    );
    expect(judgeIssuesOf(call({ outcome: 'blocked' }), two())).toEqual([]);
  });

  it('P229b pick must be byte-identical to the candidate, else answer merge', () => {
    const pick = (u: NonNullable<StepDoneCall['units']>) =>
      call({ units: u, fusion: { verdict: 'pick', picked: 'C2', reasons: ['best order'] } });
    expect(judgeIssuesOf(pick(units('b')), two())).toEqual([]);
    expect(judgeIssuesOf(pick(units('a')), two())).toEqual([
      "fusion-pick-differs: your units differ from C2's; send its units unchanged or answer merge",
    ]);
    expect(
      judgeIssuesOf(
        call({ units: units('b'), fusion: { verdict: 'pick', reasons: ['r'] } }),
        two(),
      ),
    ).toEqual(['fusion-pick-unnamed: pick names fusion.picked']);
  });

  it('F-99 merge and pick without units are refused; own without units stays valid', () => {
    expect(
      judgeIssuesOf(
        call({ fusion: { verdict: 'merge', from: ['C1', 'C2'], reasons: ['r'] } }),
        two(),
      ),
    ).toEqual(['fusion-merge-units: merge sends the resulting units in step_done.units']);
    expect(
      judgeIssuesOf(call({ fusion: { verdict: 'pick', picked: 'C1', reasons: ['r'] } }), two()),
    ).toEqual(['fusion-pick-units: pick sends the resulting units in step_done.units']);
    expect(judgeIssuesOf(call({ fusion: { verdict: 'own', reasons: ['r'] } }), two())).toEqual([]);
  });

  it('P229b merge names proposed candidates only; own names none', () => {
    const merge = (from: ('C1' | 'C2' | 'C3')[]) =>
      call({ units: units('m'), fusion: { verdict: 'merge', from, reasons: ['r'] } });
    expect(judgeIssuesOf(merge(['C1', 'C2']), two())).toEqual([]);
    expect(judgeIssuesOf(merge([]), two())).toEqual([
      'fusion-merge-from: merge names the candidates it takes from',
    ]);
    expect(judgeIssuesOf(merge(['C3']), two())[0]).toMatch(
      /^fusion-unknown-candidate: C3 proposed no plan; proposed: C1, C2/,
    );
    expect(
      judgeIssuesOf(
        call({
          units: units('o'),
          fusion: { verdict: 'own', reasons: ['both miss the migration'] },
        }),
        two(),
      ),
    ).toEqual([]);
    expect(
      judgeIssuesOf(
        call({ units: units('o'), fusion: { verdict: 'own', from: ['C1'], reasons: ['r'] } }),
        two(),
      ),
    ).toEqual(['fusion-own-from: own takes no candidate; name none']);
  });

  it('F-227 pick names one candidate (fusion-pick-from), merge names fusion.from not picked (fusion-merge-picked)', () => {
    expect(
      judgeIssuesOf(
        call({
          units: units('a'),
          fusion: { verdict: 'pick', picked: 'C1', from: ['C1', 'C2'], reasons: ['r'] },
        }),
        two(),
      ),
    ).toEqual(['fusion-pick-from: pick takes one candidate; several are a merge']);
    expect(
      judgeIssuesOf(
        call({
          units: units('m'),
          fusion: { verdict: 'merge', picked: 'C1', from: ['C1', 'C2'], reasons: ['r'] },
        }),
        two(),
      ),
    ).toEqual(['fusion-merge-picked: merge names fusion.from, not picked']);
  });

  it('F-229 merge names each candidate once and a merge of one candidate with its own unchanged units is a pick', () => {
    const merge = (from: ('C1' | 'C2')[], u = units('m')) =>
      judgeIssuesOf(call({ units: u, fusion: { verdict: 'merge', from, reasons: ['r'] } }), two());
    expect(merge(['C1', 'C1'])).toEqual(['fusion-merge-from: merge names each candidate once']);
    expect(merge(['C1'], units('a'))).toEqual([
      'fusion-merge-one: merge of C1 alone with its units unchanged is a pick; answer pick',
    ]);
    // Свои куски из одного кандидата — настоящее слияние (правка), не pick.
    expect(merge(['C1'], units('m'))).toEqual([]);
  });

  it('F-228 a judge that says blocked with a pick and no units gets the units refusal, not a hash mismatch', () => {
    expect(
      judgeIssuesOf(
        call({ outcome: 'blocked', fusion: { verdict: 'pick', picked: 'C1', reasons: ['r'] } }),
        two(),
      ),
    ).toEqual(['fusion-pick-units: pick sends the resulting units in step_done.units']);
  });

  it('F-66 F-116 F-254 done and partial need a verdict with or without units, blocked needs none', () => {
    const missing = /^fusion-verdict-missing: candidate plans C1, C2/;
    expect(judgeIssuesOf(call({}), two())[0]).toMatch(missing);
    expect(judgeIssuesOf(call({ outcome: 'partial' }), two())[0]).toMatch(missing);
    expect(judgeIssuesOf(call({ units: units('x') }), two())[0]).toMatch(missing);
    expect(judgeIssuesOf(call({ outcome: 'blocked' }), two())).toEqual([]);
    expect(judgeIssuesOf(call({ outcome: 'blocked', units: units('x') }), two())).toEqual([]);
  });

  it('F-255 F-256 units byte-identical to a candidate answer pick, whatever merge or own says', () => {
    const verdict = (fusion: NonNullable<StepDoneCall['fusion']>, u = units('a')) =>
      judgeIssuesOf(call({ units: u, fusion }), two());
    expect(verdict({ verdict: 'merge', from: ['C1', 'C2'], reasons: ['r'] })).toEqual([
      "fusion-merge-identical: your units are byte-identical to C1's plan, which is a pick; answer pick",
    ]);
    expect(verdict({ verdict: 'merge', from: ['C2'], reasons: ['r'] })).toEqual([
      "fusion-merge-identical: your units are byte-identical to C1's plan, which is a pick; answer pick",
    ]);
    expect(verdict({ verdict: 'own', reasons: ['r'] })).toEqual([
      "fusion-own-identical: your units are byte-identical to C1's plan, which is a pick; answer pick",
    ]);
    // Контроль: свои куски у merge и own, и pick с совпавшими кусками чисты.
    expect(verdict({ verdict: 'merge', from: ['C1', 'C2'], reasons: ['r'] }, units('m'))).toEqual(
      [],
    );
    expect(verdict({ verdict: 'own', reasons: ['r'] }, units('m'))).toEqual([]);
    expect(verdict({ verdict: 'pick', picked: 'C1', reasons: ['r'] })).toEqual([]);
  });

  it('P229c no candidate proposed: the plan runs plain and a verdict is refused', () => {
    const none = fusionCandidatesOf(state());
    expect(judgeIssuesOf(call({ units: units('x') }), none)).toEqual([]);
    expect(
      judgeIssuesOf(call({ units: units('x'), fusion: { verdict: 'own', reasons: ['r'] } }), none),
    ).toEqual(['fusion-no-candidates: no candidate plan was proposed; drop the fusion field']);
  });

  it('P229b the judged line lists candidates by label with hash and unit count, failures with reasons', () => {
    const got = fusionJudgedOf(
      'j1',
      { verdict: 'merge', from: ['C1', 'C2'], reasons: ['r'] },
      two(),
    );
    expect(got).toMatchObject({
      judgeStepId: 'j1',
      verdict: 'merge',
      picked: null,
      from: ['C1', 'C2'],
      candidates: [
        { label: 'C1', stepId: S1, units: 2, planHash: planHashOf(units('a')) },
        { label: 'C2', stepId: S2, units: 2 },
      ],
      failed: [],
    });
    expect(
      fusionJudgedOf('j1', { verdict: 'pick', picked: 'C2', reasons: ['r'] }, two()),
    ).toMatchObject({ picked: 'C2', from: ['C2'] });
  });

  it('F-139 a failed slot keeps its step and reason in the judged line, and own names no candidate', () => {
    const oneFailed = fusionCandidatesOf(
      state({
        steps: {
          [S1]: step('plan-fusion-1', 'done', 10, units('a')),
          [S2]: step('plan-fusion-2', 'failed', 20, undefined, 'boom'),
        },
      }),
    );
    expect(
      fusionJudgedOf('j1', { verdict: 'pick', picked: 'C1', reasons: ['r'] }, oneFailed),
    ).toMatchObject({
      failed: [{ label: 'C2', stepId: S2, reason: 'failed: boom' }],
    });
    // `own` пишет пустой `from` и нет выбранного: ни одного кандидата судья не взял.
    expect(
      fusionJudgedOf('j1', { verdict: 'own', reasons: ['both miss it'] }, oneFailed),
    ).toMatchObject({ verdict: 'own', picked: null, from: [] });
  });
});
