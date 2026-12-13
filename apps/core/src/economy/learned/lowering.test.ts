import { describe, expect, it } from 'vitest';
import type { FirstPassSample, SampleArm } from '@agentdeck/contracts/core/economy';
import { LOWERING_DEFAULT, type Lowering } from '@agentdeck/contracts/core/lead';
import { CLI_VERSION_UNREAD } from '../tier-lowering.ts';
import { bucketOf, loweringArmOf, loweringOf } from './lowering.ts';
import type { LoweringQuery } from './learned.types.ts';

/**
 * Этап 18 P224 (ref §3.0 Q5, A3, F4, F6): машина состояний выученного понижения — таблица каждого
 * перехода. Пробы — как их даёт `learnFrom`: рука, вид работы, риск, класс, модель и версия CLI.
 */

const Q: LoweringQuery = {
  key: { project: 'r1', stepKind: 'work', adapter: 'claude', route: 'login', model: 'opus' },
  workKind: 'code-mechanical',
  riskTier: 'R1',
  class: 'S',
  lowerTo: { model: 'sonnet', capability: 'strong' },
  ceilingHuman: false,
  promotionRungs: 0,
};

let seq = 0;

/**
 * Пробы по образцу: `P` — чистый первый проход, `F` — провал, `R` — засчитан, но переделан после
 * ревью, `C` — растяжка. Время растёт через все вызовы — порядок вызовов = порядок проб.
 */
function run(
  pattern: string,
  arm: SampleArm = 'lowered',
  extra: Partial<FirstPassSample> = {},
): FirstPassSample[] {
  return [...pattern].map((c) => {
    seq += 1;
    return {
      sampleId: `${arm[0]}${seq}`,
      at: seq,
      passed: c === 'P' || c === 'R',
      rung: 'sonnet·high',
      class: 'S',
      arm,
      workKind: 'code-mechanical',
      riskTier: 'R1',
      served: 'claude-sonnet-5',
      cliVersion: '2.1.310',
      ...(c === 'R' ? { reworked: true } : {}),
      ...(c === 'C' ? { catastrophic: 'tripwire: touched .env outside owned paths' } : {}),
      ...extra,
    };
  });
}

const clean = (n: number, extra: Partial<FirstPassSample> = {}) =>
  run('P'.repeat(n), 'lowered', extra);

const of = (
  samples: FirstPassSample[],
  q: Partial<LoweringQuery> = {},
  p: Lowering = LOWERING_DEFAULT,
) => loweringOf({ ...Q, ...q }, samples, p);

describe('stage 18 P224 lowering state machine: ceiling (never lowered)', () => {
  // Причина — своя у каждой защиты (F-313): перестановка защит в `lowering.ts` краснит строку.
  it.each<[string, Partial<LoweringQuery>, Lowering | undefined, RegExp]>([
    ['R2', { riskTier: 'R2' }, undefined, /^R2: never lowered/],
    ['R3', { riskTier: 'R3' }, undefined, /^R3: never lowered/],
    ['review', { workKind: 'review' }, undefined, /^review is never lowered/],
    ['plan', { workKind: 'plan' }, undefined, /^plan is never lowered/],
    ['promoted ceiling key', { promotionRungs: 1 }, undefined, /is promoted 1 rung/],
    ['no rung below', { lowerTo: null }, undefined, /^no rung below the ceiling/],
    [
      'F6: haiku-class rung without a human ceiling',
      { lowerTo: { model: 'haiku', capability: 'standard' } },
      undefined,
      /haiku is standard, below strong/,
    ],
    [
      'unknown-class rung',
      { lowerTo: { model: 'x', capability: 'unknown' } },
      undefined,
      /x is unknown, below strong/,
    ],
    ['lowering off', {}, { ...LOWERING_DEFAULT, enabled: false }, /^learned lowering is off/],
    [
      'R1 probe share 0',
      {},
      { ...LOWERING_DEFAULT, probe: { R0: 0.2, R1: 0 } },
      /^probe share at R1 is 0/,
    ],
    [
      'F-314: R1 probe share under half a percent rounds to 0',
      {},
      { ...LOWERING_DEFAULT, probe: { R0: 0.2, R1: 0.004 } },
      /^probe share at R1 is 0/,
    ],
  ])('%s ⇒ ceiling, nothing probed, reason named', (_name, q, policy, reason) => {
    // 12 чистых пониженных проб ровно этого ключа не открывают понижение там, где его нет.
    const tier = q.riskTier ?? Q.riskTier;
    const kind = q.workKind ?? Q.workKind;
    const got = of(clean(12, { riskTier: tier, workKind: kind }), q, policy);
    expect(got).toMatchObject({ state: 'ceiling', probeShare: 0, holdout: 0 });
    expect(got.why.at(-1)).toMatch(reason);
  });

  it('F-318: exactly half a percent is still one bucket of a hundred: probed, the boundary of the F-314 rounding', () => {
    const got = of([], {}, { ...LOWERING_DEFAULT, probe: { R0: 0.2, R1: 0.005 } });
    expect(got).toMatchObject({ state: 'probing', probeShare: 0.005 });
  });

  it('F6: a haiku-class rung under a human ceiling is probed', () => {
    const got = of([], { lowerTo: { model: 'haiku', capability: 'standard' }, ceilingHuman: true });
    expect(got).toMatchObject({ state: 'probing', probeShare: 0.1 });
  });
});

describe('stage 18 P224 lowering state machine: probing → lowered-default', () => {
  it('no samples: probing at R0 20 %, R1 10 % (A3)', () => {
    expect(of([], { riskTier: 'R0' })).toMatchObject({
      state: 'probing',
      probeShare: 0.2,
      clean: 0,
    });
    expect(of([])).toMatchObject({ state: 'probing', probeShare: 0.1, holdout: 0, needed: 12 });
  });

  it('11 clean lowered first passes stay probing; the 12th enters lowered-default with a 10 % holdout', () => {
    expect(of(clean(11))).toMatchObject({ state: 'probing', clean: 11, probeShare: 0.1 });
    const s = clean(12);
    const got = of(s);
    expect(got).toMatchObject({ state: 'lowered-default', clean: 12, probeShare: 0, holdout: 0.1 });
    expect(got.evidence).toEqual(s.map((x) => x.sampleId));
  });

  it('samples of another work kind, risk tier or task class are another key', () => {
    const foreign = [
      ...clean(12, { workKind: 'docs' }),
      ...clean(12, { riskTier: 'R0' }),
      ...clean(12, { class: 'M' }),
    ];
    expect(of(foreign)).toMatchObject({ state: 'probing', clean: 0 });
  });

  it('ceiling-arm failures do not move the lowering state; their rate is named', () => {
    const got = of([...run('FFFFPPPPPP', 'ceiling'), ...clean(12)]);
    expect(got.state).toBe('lowered-default');
    expect(got.why.at(-1)).toContain('ceiling arm first pass 60 %');
  });

  it('a delegated-arm sample is not a lowered probe', () => {
    expect(of(run('P'.repeat(12), 'delegated'))).toMatchObject({ state: 'probing', clean: 0 });
  });
});

describe('stage 18 P224 lowering state machine: back to probing (F4, version probation)', () => {
  it('first caught failure while lowered-default ⇒ probing, count reset; 12 clean again ⇒ lowered-default', () => {
    const fell = [...clean(12), ...run('F')];
    const got = of(fell);
    expect(got).toMatchObject({ state: 'probing', clean: 0, probeShare: 0.1 });
    expect(got.why.join('\n')).toContain('while lowered-default: back to probing, count reset');
    expect(of([...fell, ...clean(11)])).toMatchObject({ state: 'probing', clean: 11 });
    expect(of([...fell, ...clean(12)])).toMatchObject({ state: 'lowered-default', clean: 12 });
  });

  it('a failure while probing resets the count: 5 clean, F, 11 clean is still probing', () => {
    expect(of([...clean(5), ...run('F'), ...clean(11)])).toMatchObject({
      state: 'probing',
      clean: 11,
    });
  });

  it('a first pass reworked after a blocking review is a caught failure', () => {
    expect(of([...clean(12), ...run('R')])).toMatchObject({ state: 'probing', clean: 0 });
  });

  it('served model or CLI version changes on a lowered sample ⇒ probing, count reset', () => {
    expect(of([...clean(12), ...clean(1, { served: 'claude-sonnet-6' })])).toMatchObject({
      state: 'probing',
      clean: 1,
    });
    expect(of([...clean(12), ...clean(1, { cliVersion: '2.2.0' })])).toMatchObject({
      state: 'probing',
      clean: 1,
    });
  });

  it('the route now serving another model or CLI version ⇒ probation before any new sample', () => {
    const s = clean(12);
    expect(of(s, { current: { served: 'claude-sonnet-5', cliVersion: '2.1.310' } }).state).toBe(
      'lowered-default',
    );
    expect(of(s, { current: { served: null, cliVersion: null } }).state).toBe('lowered-default');
    expect(of(s, { current: { served: 'claude-sonnet-6' } })).toMatchObject({
      state: 'probing',
      clean: 0,
    });
    expect(of(s, { current: { cliVersion: '2.2.0' } }).state).toBe('probing');
  });

  // Дорога, что ещё читает версию CLI (`CLI_VERSION_UNREAD`), — «версия не прочитана», а не версия
  // «unread»: объяснение сброса так и называет.
  it('the road still reading the CLI version ⇒ probation whose reason says «not read yet», never «unread» as a version', () => {
    expect(CLI_VERSION_UNREAD).toBe('unread');
    const got = of(clean(12), { current: { cliVersion: CLI_VERSION_UNREAD } });
    expect(got.state).toBe('probing');
    const reason = got.why.join('\n');
    expect(reason).toContain(
      'the route now serves claude-sonnet-5@(version not read yet), the count was on claude-sonnet-5@2.1.310: probation, count reset',
    );
    expect(reason).not.toContain('@unread');
  });

  // F-25/F-59/F-77/F-78: пробы без названной версии (`cliVersion: null` — заглушка дороги) не «другая
  // версия»: неназванное с любой стороны не сбрасывает счёт.
  describe('an unnamed model or version is not a difference (F-25, F-59, F-77, F-78)', () => {
    // Проба без названной версии — ключа `cliVersion` в записи нет (`samplesOfJournal` не пишет заглушку).
    const unnamed = (n: number, field: 'cliVersion' | 'served' = 'cliVersion') =>
      clean(n).map(({ [field]: _dropped, ...rest }): FirstPassSample => rest);

    it('12 samples without a version, the road then reads one ⇒ the lowering holds', () => {
      expect(of(unnamed(12), { current: { cliVersion: '2.1.0' } })).toMatchObject({
        state: 'lowered-default',
        clean: 12,
      });
    });

    it('6 samples without a version, then 6 with one ⇒ lowered-default after 12', () => {
      expect(of([...unnamed(6), ...clean(6)])).toMatchObject({
        state: 'lowered-default',
        clean: 12,
      });
    });

    it('12 clean without a version and a 13th with a real one ⇒ lowered-default, 13 clean', () => {
      expect(of([...unnamed(12), ...clean(1)])).toMatchObject({
        state: 'lowered-default',
        clean: 13,
      });
    });

    it('12 named, then one sample whose version read failed ⇒ the count holds', () => {
      expect(of([...clean(12), ...unnamed(1)])).toMatchObject({
        state: 'lowered-default',
        clean: 13,
      });
    });

    it('11 named and a flaky tail without a version, the road names one ⇒ no probation reset', () => {
      expect(
        of([...clean(11), ...unnamed(1)], { current: { cliVersion: '2.1.310' } }),
      ).toMatchObject({ state: 'lowered-default', clean: 12 });
    });

    it('an unnamed tail does not hide a real move: the count was on 2.1.310, the road reads 2.2.0', () => {
      expect(of([...clean(11), ...unnamed(1)], { current: { cliVersion: '2.2.0' } })).toMatchObject(
        { state: 'probing', clean: 0 },
      );
    });

    it('an unnamed served model is not a difference either; a named different one still is', () => {
      expect(of([...clean(12), ...unnamed(1, 'served')])).toMatchObject({
        state: 'lowered-default',
        clean: 13,
      });
      expect(of([...clean(12), ...clean(1, { served: 'claude-sonnet-6' })])).toMatchObject({
        state: 'probing',
        clean: 1,
      });
      expect(
        of([...clean(6), ...unnamed(1, 'served'), ...clean(5, { served: 'claude-sonnet-6' })]),
      ).toMatchObject({ state: 'probing', clean: 5 });
    });

    it('a named version after an unnamed one still resets when it differs from the last named one', () => {
      expect(of([...clean(12), ...unnamed(1), ...clean(1, { cliVersion: '2.2.0' })])).toMatchObject(
        { state: 'probing', clean: 1 },
      );
    });
  });
});

describe('stage 18 P224 lowering state machine: frozen (tripwire, F4)', () => {
  it('a tripwire on a lowered sample freezes the key; later clean samples do not thaw it', () => {
    const tripped = [...clean(3), ...run('C')];
    const got = of(tripped);
    expect(got).toMatchObject({ state: 'frozen', probeShare: 0, holdout: 0 });
    expect(got.evidence).toEqual([tripped.at(-1)!.sampleId]);
    expect(got.why.at(-1)).toContain('until a human learned-reset');
    expect(of([...tripped, ...clean(30)]).state).toBe('frozen');
    expect(of([...clean(12), ...run('C')]).state).toBe('frozen');
  });

  it('frozen is reported even where lowering is otherwise closed', () => {
    expect(of(run('C'), {}, { ...LOWERING_DEFAULT, enabled: false }).state).toBe('frozen');
  });
});

describe('stage 18 P224 deterministic probe and holdout per (task, unit)', () => {
  it('FNV-1a buckets are pinned', () => {
    expect(bucketOf('')).toBe(61);
    expect(bucketOf('a')).toBe(20);
  });

  it('same unit ⇒ same arm; shares land near the policy over 2000 units', () => {
    const probing = of([], { riskTier: 'R0' });
    const def = of(clean(12));
    expect(loweringArmOf(probing, 't1', 'u1')).toEqual(loweringArmOf(probing, 't1', 'u1'));
    let probes = 0;
    let holdouts = 0;
    for (let i = 0; i < 2000; i += 1) {
      const p = loweringArmOf(probing, `task-${i}`, 'unit-a');
      expect(p.arm).toBe(p.probe ? 'lowered' : 'ceiling');
      if (p.probe) probes += 1;
      const h = loweringArmOf(def, `task-${i}`, 'unit-a');
      expect(h.arm).toBe(h.holdout ? 'ceiling' : 'lowered');
      if (h.holdout) holdouts += 1;
    }
    expect(probes / 2000).toBeGreaterThan(0.16);
    expect(probes / 2000).toBeLessThan(0.24);
    expect(holdouts / 2000).toBeGreaterThan(0.07);
    expect(holdouts / 2000).toBeLessThan(0.13);
  });

  it('ceiling and frozen never lower a unit', () => {
    for (const state of ['ceiling', 'frozen'] as const)
      expect(loweringArmOf({ state, probeShare: 1, holdout: 0 }, 't', 'u')).toEqual({
        arm: 'ceiling',
        probe: false,
        holdout: false,
        bucket: -1,
      });
  });
});
