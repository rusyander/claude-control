import type { FirstPassSample } from '@agentdeck/contracts/core/economy';
import { LOWERING_DEFAULT } from '@agentdeck/contracts/core/lead';
import { describe, expect, it } from 'vitest';
import { createClaudeAdapter } from '../adapters/claude/claude.ts';
import { capabilitiesOf } from '../bootstrap/economy-wiring/capabilities.ts';
import { laddersOf } from '../bootstrap/economy-wiring/ladders.ts';
import { bucketOf, loweringOf } from './learned/index.ts';
import type { LoweringQuery } from './learned/learned.types.ts';
import { tierDecisionBody } from './records.ts';
import { captureTierInput, replayTierInput, type TierCaptureRecord } from './tier-capture.ts';
import { CLI_VERSION_UNREAD, roadKeyOf } from './tier-lowering.ts';
import { decideTier } from './tier.ts';
import type { AllowedRoute, TierInput, TierRisk } from './tier.types.ts';

/**
 * Понижение по риску в суде `tier` (этап 18, P225, ref B3/B4/B7) на настоящей лестнице Claude
 * (`laddersOf` над переходником): ветви, которые загрузка дёшево не достаёт (R1 требует
 * прочитанного реестра проверок), профиль «Максимум качества», снятие и повтор входа с портом
 * понижения, и что без риска на входе решение то же байт в байт.
 */

const TASK = '01920000-0000-7000-8000-0000000000a1';
const STEP = '01920000-0000-7000-8000-0000000000c1';
const D: AllowedRoute = {
  adapter: 'claude',
  route: { kind: 'cli-login', id: 'cli-login:claude' },
  modelPattern: '*',
};
const adapters = { all: () => [createClaudeAdapter()] };

const R = (tier: TierRisk['tier'], over: Partial<TierRisk> = {}): TierRisk => ({
  tier,
  workKind: 'code-logic',
  unknown: false,
  contract: false,
  probe: true,
  ...over,
});

/** Доля пробы ступени R1 в целых процентах — из политики, а не число в тесте (F-323). */
const R1_SHARE = Math.round(LOWERING_DEFAULT.probe.R1 * 100);
const HOLDOUT_SHARE = Math.round(LOWERING_DEFAULT.holdout * 100);

const unitId = (i: number): string => `01920000-0000-7000-8000-${String(i).padStart(12, '0')}`;

/** Единица, чья корзина пробы попадает (`hit`) или нет в долю `share` (0–100). */
function unitIn(share: number, hit: boolean): string {
  for (let i = 0; ; i += 1) {
    const id = unitId(i);
    if (bucketOf(`probe|${TASK}|${id}`) < share === hit) return id;
  }
}

/** Единица с корзиной ровно `bucket` под солью `salt` (`probe`/`holdout`): край доли, не любая сторона. */
function unitAt(salt: 'probe' | 'holdout', bucket: number): string {
  for (let i = 0; ; i += 1) {
    const id = unitId(i);
    if (bucketOf(`${salt}|${TASK}|${id}`) === bucket) return id;
  }
}

const input = (over: Partial<TierInput> = {}): TierInput => ({
  taskId: TASK,
  unitId: unitIn(R1_SHARE, true),
  stepId: STEP,
  stepModel: { tier: 'lower-if-mechanical' },
  allowed: [D],
  ceiling: 'opus',
  overrides: [],
  stepKind: 'work',
  stepChecks: { mid: 'narrow', required: [] },
  role: 'implement',
  project: 'r1',
  taskClass: null,
  ladders: laddersOf(adapters),
  capabilities: capabilitiesOf(adapters),
  learnedLowering: (q) => loweringOf(q, [], LOWERING_DEFAULT),
  ...over,
});

const ok = (d: ReturnType<typeof decideTier>) => {
  if (!d.ok) throw new Error(d.reasons.join('; '));
  return d;
};

describe('tier lowering by piece risk (stage 18, P225)', () => {
  it('no risk on the input: the pre-stage-18 shape (sonnet, lowered; no risk and no lowering fields); the byte-for-byte freeze is tier.golden.test.ts', () => {
    const { risk: _risk, learnedLowering: _l, ...plain } = input({ risk: R('R0') });
    const before = ok(decideTier(plain));
    expect(before).toMatchObject({ model: 'sonnet', applied: 'lowered' });
    expect(before).not.toHaveProperty('risk');
    expect(before).not.toHaveProperty('lowering');
    expect(tierDecisionBody(before).output).not.toHaveProperty('risk');
  });

  it('R1 code-logic under a check: a unit inside the 10 % probe share is lowered as a probe; one outside stays at the ceiling with the reason', () => {
    const hit = ok(decideTier(input({ risk: R('R1') })));
    expect(hit).toMatchObject({ model: 'sonnet', applied: 'lowered' });
    expect(hit.lowering).toEqual({ state: 'probing', by: 'probe', probe: true, holdout: false });
    expect(tierDecisionBody(hit).output).toMatchObject({
      risk: { tier: 'R1', workKind: 'code-logic' },
      lowering: { by: 'probe' },
    });
    const miss = ok(decideTier(input({ risk: R('R1'), unitId: unitIn(R1_SHARE, false) })));
    expect(miss).toMatchObject({ model: 'opus', applied: 'ceiling' });
    expect(miss.reasons.join('\n')).toContain('unit outside the probe share');
  });

  it('R1 mechanical with a complete contract is lowered by the contract even outside the probe share', () => {
    const d = ok(
      decideTier(
        input({
          risk: R('R1', { contract: true }),
          role: 'mechanical',
          unitId: unitIn(R1_SHARE, false),
        }),
      ),
    );
    expect(d).toMatchObject({ model: 'sonnet', applied: 'lowered' });
    expect(d.lowering?.by).toBe('contract');
  });

  it('max-quality (probe off): the learned key is never asked, an implement step stays at the ceiling; a contract piece still lowers', () => {
    const asked: LoweringQuery[] = [];
    const spy = (q: LoweringQuery) => (asked.push(q), loweringOf(q, [], LOWERING_DEFAULT));
    const kept = ok(decideTier(input({ risk: R('R0', { probe: false }), learnedLowering: spy })));
    expect(kept).toMatchObject({ model: 'opus', applied: 'ceiling' });
    expect(kept.reasons.join('\n')).toContain('probing is off for this profile');
    expect(asked).toHaveLength(0);
    const contract = ok(
      decideTier(
        input({
          risk: R('R0', { probe: false, contract: true }),
          role: 'mechanical',
          learnedLowering: spy,
        }),
      ),
    );
    expect(contract.lowering?.by).toBe('contract');
  });

  it('R2 for not knowing its paths names the unknown; R3 review raises a human-free reviewer effort to xhigh, a human effort stays', () => {
    const unknown = ok(decideTier(input({ risk: R('R2', { unknown: true, contract: true }) })));
    expect(unknown).toMatchObject({ model: 'opus', applied: 'ceiling' });
    expect(unknown.reasons.join('\n')).toContain('own paths unknown');
    const review = {
      stepKind: 'review',
      role: 'review' as const,
      stepModel: { tier: 'ceiling' as const },
    };
    const raised = ok(decideTier(input({ ...review, risk: R('R3') })));
    expect(raised.effort).toBe('xhigh');
    const human = ok(
      decideTier(
        input({
          ...review,
          risk: R('R3'),
          overrides: [
            {
              seq: 1,
              scope: 'task',
              scopeId: TASK,
              field: 'effort',
              value: 'medium',
              timing: 'now',
            },
          ],
        }),
      ),
    );
    expect(human.effort).toBe('medium');
  });

  it('capture and replay: the lowering table is captured with the decision and the replay answers from it alone', () => {
    const records: TierCaptureRecord[] = [];
    const live = input({ risk: R('R0', { workKind: 'docs' }) });
    const decided = decideTier(live, 'step', (r) => records.push(r));
    expect(records).toHaveLength(1);
    const row = records[0] as TierCaptureRecord;
    expect(row.input.lowering).toHaveLength(1);
    expect(row.input).not.toHaveProperty('learnedLowering');
    expect(decideTier(replayTierInput(row.input))).toEqual(decided);
    // Другой вопрос, чем записанный (другая единица — тот же ключ, другой ответ не нужен; другой
    // класс — другой вопрос): повтор падает, а не угадывает.
    expect(() => decideTier(replayTierInput({ ...row.input, taskClass: 'S' }))).toThrow(
      'lowering query',
    );
    expect(captureTierInput(live, 'step', () => {}).input.learnedLowering).toBeTypeOf('function');
  });

  it('lowered-default from learned samples lowers by default; a frozen key keeps even a contract piece at the ceiling', () => {
    const at = (i: number, extra: Partial<FirstPassSample> = {}): FirstPassSample => ({
      sampleId: `s${i}`,
      at: i,
      passed: true,
      rung: 'sonnet·high',
      class: null,
      arm: 'lowered',
      workKind: 'code-logic',
      riskTier: 'R1',
      served: 'sonnet',
      cliVersion: '1',
      ...extra,
    });
    const clean = Array.from({ length: 12 }, (_, i) => at(i));
    const fromTable = (rows: FirstPassSample[]) => (q: LoweringQuery) =>
      loweringOf(q, rows, LOWERING_DEFAULT);
    const byDefault = ok(
      decideTier(
        input({
          risk: R('R1'),
          unitId: unitIn(R1_SHARE, false),
          learnedLowering: fromTable(clean),
        }),
      ),
    );
    expect(byDefault.lowering).toMatchObject({ state: 'lowered-default', by: 'lowered-default' });
    const frozen = ok(
      decideTier(
        input({
          risk: R('R1', { contract: true }),
          role: 'mechanical',
          learnedLowering: fromTable([at(0, { passed: false, catastrophic: 'tripwire: x' })]),
        }),
      ),
    );
    expect(frozen).toMatchObject({ model: 'opus', applied: 'ceiling' });
    expect(frozen.lowering).toMatchObject({ state: 'frozen', by: null });
  });
});

describe('tier lowering: delegated step carries no lowering of the top pick (F-158)', () => {
  const OWN: AllowedRoute = {
    adapter: 'claude',
    route: { kind: 'local', id: 'local:own' },
    modelPattern: 'qwen-coder',
    roles: ['mechanical'],
  };
  const withVerdict = (verdict: 'keep' | 'delegate') =>
    ok(
      decideTier(
        input({
          risk: R('R1', { contract: true, workKind: 'code-mechanical' }),
          role: 'mechanical',
          allowed: [D, OWN],
          defaultAdapter: 'claude',
          routeCapabilities: { 'local:own': { 'qwen-coder': 'standard' } },
          delegation: { verdict, difficulty: 'trivial', floor: 'light', reasons: [], signals: {} },
        }),
      ),
    );

  it('keep: the contract lowering of the top pick stays on the row; delegate: the row has none', () => {
    const kept = withVerdict('keep');
    expect(kept.lowering?.by).toBe('contract');
    const delegated = withVerdict('delegate');
    expect(delegated.route.id).toBe('local:own');
    expect(delegated.lowering).toBeUndefined();
    expect(tierDecisionBody(delegated).output).not.toHaveProperty('lowering');
  });
});

describe('tier lowering: review of stage 18 (F-59, F-60, F-105)', () => {
  const sample = (i: number, extra: Partial<FirstPassSample> = {}): FirstPassSample => ({
    sampleId: `s${i}`,
    at: i,
    passed: true,
    rung: 'sonnet·high',
    class: null,
    arm: 'lowered',
    workKind: 'code-logic',
    riskTier: 'R1',
    served: 'sonnet',
    cliVersion: '1',
    ...extra,
  });
  const fromTable = (rows: FirstPassSample[]) => (q: LoweringQuery) =>
    loweringOf(q, rows, LOWERING_DEFAULT);

  it('F-105: max-quality (probe off) still honours a tripwire freeze on a contract piece', () => {
    const frozen = ok(
      decideTier(
        input({
          risk: R('R1', { probe: false, contract: true }),
          role: 'mechanical',
          learnedLowering: fromTable([sample(0, { passed: false, catastrophic: 'tripwire: x' })]),
        }),
      ),
    );
    expect(frozen).toMatchObject({ model: 'opus', applied: 'ceiling' });
    expect(frozen.lowering).toMatchObject({ state: 'frozen', by: null });
    expect(frozen.reasons.join('\n')).toContain('lowering key frozen by a tripwire');
  });

  it('F-59: a road that now serves another CLI version sends a lowered-default key back to probation', () => {
    const clean = Array.from({ length: 12 }, (_, i) => sample(i));
    const base = {
      risk: R('R1'),
      unitId: unitIn(R1_SHARE, false),
      learnedLowering: fromTable(clean),
    };
    expect(ok(decideTier(input(base))).lowering).toMatchObject({ state: 'lowered-default' });
    const moved = ok(
      decideTier(
        input({
          ...base,
          roadFacts: { [roadKeyOf('claude', 'cli-login:claude')]: { cliVersion: '2' } },
        }),
      ),
    );
    expect(moved.lowering).toMatchObject({ state: 'probing' });
  });

  it('F-131: a CLI version the core has not read yet is a version that differs: the key earned on a read version goes to probation, never lowers without a trial', () => {
    const clean = Array.from({ length: 12 }, (_, i) => sample(i, { cliVersion: '2.1.310' }));
    const base = {
      risk: R('R1'),
      unitId: unitIn(R1_SHARE, false),
      learnedLowering: fromTable(clean),
    };
    const key = roadKeyOf('claude', 'cli-login:claude');
    // Контроль: на той же версии ключ остаётся понижением по умолчанию — проба ниже не пустая.
    expect(
      ok(decideTier(input({ ...base, roadFacts: { [key]: { cliVersion: '2.1.310' } } }))).lowering,
    ).toMatchObject({ state: 'lowered-default' });
    expect(
      ok(decideTier(input({ ...base, roadFacts: { [key]: { cliVersion: CLI_VERSION_UNREAD } } })))
        .lowering,
    ).toMatchObject({ state: 'probing' });
  });

  it('F-60: a version the road gave for ANOTHER adapter on the same route does not move the key of the picked one', () => {
    const clean = Array.from({ length: 12 }, (_, i) => sample(i));
    const base = {
      risk: R('R1'),
      unitId: unitIn(R1_SHARE, false),
      learnedLowering: fromTable(clean),
    };
    const foreign = ok(
      decideTier(
        input({
          ...base,
          roadFacts: { [roadKeyOf('qwen', 'cli-login:claude')]: { cliVersion: '9' } },
        }),
      ),
    );
    expect(foreign.lowering).toMatchObject({ state: 'lowered-default' });
  });

  it('F-60: the raise query names the capability class of the picked model, so a cold ceiling key takes the class ring', () => {
    const asked: { capability?: string }[] = [];
    ok(
      decideTier(
        input({
          risk: R('R1'),
          learnedRaise: (q) => (asked.push(q), null),
        }),
      ),
    );
    expect(asked.length).toBeGreaterThan(0);
    expect(asked.every((q) => typeof q.capability === 'string')).toBe(true);
  });
});

describe('tier lowering: share edges and kept branches (F-323, F-324)', () => {
  const clean = Array.from({ length: 12 }, (_, i): FirstPassSample => ({
    sampleId: `s${i}`,
    at: i,
    passed: true,
    rung: 'sonnet·high',
    class: null,
    arm: 'lowered',
    workKind: 'code-logic',
    riskTier: 'R1',
    served: 'sonnet',
    cliVersion: '1',
  }));

  it('F-323: the probe share is `bucket < share` — the unit AT the share stays at the ceiling, the one just under it is lowered', () => {
    const at = ok(decideTier(input({ risk: R('R1'), unitId: unitAt('probe', R1_SHARE) })));
    expect(at).toMatchObject({ model: 'opus', applied: 'ceiling' });
    expect(at.reasons.join('\n')).toContain(`unit outside the probe share (bucket ${R1_SHARE})`);
    const under = ok(decideTier(input({ risk: R('R1'), unitId: unitAt('probe', R1_SHARE - 1) })));
    expect(under).toMatchObject({ model: 'sonnet', applied: 'lowered' });
    expect(under.lowering).toMatchObject({ by: 'probe', probe: true });
    expect(under.reasons.join('\n')).toContain(`probe arm, bucket ${R1_SHARE - 1}`);
  });

  it('F-323: the holdout is `bucket < holdout` — the unit AT the holdout is lowered by default, the one just under it is held at the ceiling', () => {
    const base = {
      risk: R('R1'),
      learnedLowering: (q: LoweringQuery) => loweringOf(q, clean, LOWERING_DEFAULT),
    };
    const at = ok(decideTier(input({ ...base, unitId: unitAt('holdout', HOLDOUT_SHARE) })));
    expect(at).toMatchObject({ model: 'sonnet', applied: 'lowered' });
    expect(at.lowering).toMatchObject({
      state: 'lowered-default',
      by: 'lowered-default',
      holdout: false,
    });
    const under = ok(decideTier(input({ ...base, unitId: unitAt('holdout', HOLDOUT_SHARE - 1) })));
    expect(under).toMatchObject({ model: 'opus', applied: 'ceiling' });
    expect(under.lowering).toMatchObject({ state: 'lowered-default', holdout: true });
    expect(under.reasons.join('\n')).toContain(`holdout bucket ${HOLDOUT_SHARE - 1}`);
  });

  it('F-324: no learned lowering key to probe — no port, or no project to key it — keeps the ceiling with that reason', () => {
    for (const over of [
      { learnedLowering: undefined },
      { project: null },
    ] as Partial<TierInput>[]) {
      const got = ok(decideTier(input({ risk: R('R1'), ...over })));
      expect(got, JSON.stringify(Object.keys(over))).toMatchObject({
        model: 'opus',
        applied: 'ceiling',
      });
      expect(got.reasons.join('\n')).toContain('no learned lowering key to probe');
    }
  });

  describe('R3 review effort (B4)', () => {
    const review = (over: Partial<TierInput>) =>
      ok(
        decideTier(
          input({
            stepKind: 'review',
            role: 'review',
            stepModel: { tier: 'ceiling' },
            risk: R('R3'),
            ...over,
          }),
        ),
      );

    it('F-324: no effort ladder for the adapter — the reason names it and the effort is left alone', () => {
      const got = review({ ladders: {} });
      expect(got.reasons).toContain('risk R3 review: no effort ladder to raise the reviewer on');
      expect(got.effort).toBeNull();
      expect(got.sources.effort).not.toBe('tier');
    });

    it('F-324: a reviewer already at the top of the ladder is not touched, and no raise is claimed', () => {
      const got = review({ stepModel: { tier: 'ceiling', effort: 'xhigh' } });
      expect(got.effort).toBe('xhigh');
      expect(got.sources.effort).not.toBe('tier');
      expect(got.reasons.join('\n')).not.toContain('reviewer effort raised');
      const low = review({ stepModel: { tier: 'ceiling', effort: 'low' } });
      expect(low.effort).toBe('xhigh');
      expect(low.reasons).toContain('risk R3 review: reviewer effort raised to xhigh');
    });
  });
});
