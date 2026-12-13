import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { CheckEntry, CheckRegistry } from '@agentdeck/contracts/core/records';
import { createTaskRegistry } from '../../conductor/tasks.ts';
import { deps as journalDeps, tempDir } from '../../journal/__fixtures__/journal-harness.ts';
import { layoutOf } from '../../platform/core-home.ts';
import type { SessionRoad } from '../session-road.ts';
import { buildVerifierWiring } from '../verifier-wiring/index.ts';
import type { ConductorWiringDeps } from './conductor-wiring.types.ts';
import { assertZoneOrder, startConductor, ZONE_ORDER } from './index.ts';
import { splitHooks } from './split.ts';
import { postStep } from '../../conductor/run/hooks.ts';
import type { ConductorHooks, StepCtx } from '../../conductor/run/run.types.ts';
import type { LiveTask } from '../../journal/resume.ts';
import type { CheckScope } from '../verifier-wiring/context.ts';
import {
  delegatedStaticRung,
  delegationStaticHooks,
  excerptOf,
  outcomeOf,
  staticAsks,
  type StaticPort,
} from './delegation-static.ts';

/**
 * Ступень L3 (этап 18, WP4, P222) — чистые части: что гнать по тронутым единицам и как читать
 * ответ входа проверок. Путь через цикл дирижёра — `conductor/run/run.delegation-static.test.ts`.
 */

const entry = (over: Partial<CheckEntry>): CheckEntry => ({
  id: 'x',
  class: 'static',
  argv: ['x'],
  cwd: '',
  unit: 'package',
  requiredAt: [],
  baseDependent: false,
  inputs: [],
  envAllow: [],
  tools: [],
  artifacts: [],
  needs: [],
  source: 'detected',
  ...over,
});

const registry = (checks: CheckEntry[]): CheckRegistry => ({
  units: { a: { paths: ['a'], consumes: [] }, b: { paths: ['b'], consumes: [] } },
  machinery: [],
  checks,
  rejected: [],
});

describe('stage 18 WP4: static asks of the L3 rung', () => {
  it('package static checks run per touched unit, project ones once on the root, other classes never', () => {
    const r = registry([
      entry({ id: 'tests', class: 'test-runner' }),
      entry({ id: 'lint' }),
      entry({ id: 'types', unit: 'project' }),
      entry({ id: 'build', class: 'build' }),
    ]);
    expect(staticAsks(r, ['b', 'a', 'gone'])).toEqual([
      { checkId: 'lint', unit: 'a' },
      { checkId: 'lint', unit: 'b' },
      { checkId: 'types', unit: '.' },
    ]);
  });

  it('a project check selecting other units is skipped; nothing touched ⇒ nothing asked', () => {
    const r = registry([entry({ id: 'lint-b', unit: 'project', selects: ['b'] })]);
    expect(staticAsks(r, ['a'])).toEqual([]);
    expect(staticAsks(r, ['b'])).toEqual([{ checkId: 'lint-b', unit: '.' }]);
    expect(staticAsks(registry([entry({ id: 'lint' })]), [])).toEqual([]);
  });
});

describe('stage 18 WP4: reading the check answer', () => {
  it('a fail is red, a pass with a record is green, a pass without a record is not green', () => {
    const ran = { kind: 'ran' as const, checkRunId: 'c', exit: 1, failing: [] };
    expect(outcomeOf({ ...ran, recordId: 'r', verdict: { kind: 'fail', reason: 'red' } })).toEqual({
      kind: 'red',
      recordId: 'r',
      why: 'exit 1',
    });
    expect(outcomeOf({ ...ran, recordId: 'r', exit: 0, verdict: { kind: 'pass' } })).toEqual({
      kind: 'green',
    });
    expect(outcomeOf({ ...ran, recordId: null, exit: 0, verdict: { kind: 'pass' } })).toMatchObject(
      { kind: 'not-run' },
    );
    expect(
      outcomeOf({ kind: 'replay', recordId: 'r', verdict: 'fail', exit: 2, header: 'h' }),
    ).toEqual({ kind: 'red', recordId: 'r', why: 'h' });
  });

  it('defer, refusal and no verdict are named not run, never green or red', () => {
    expect(outcomeOf({ kind: 'defer', until: 'window', reason: 'w' })).toEqual({
      kind: 'not-run',
      why: 'deferred until window: w',
    });
    expect(outcomeOf({ kind: 'refuse', unmet: [], next: '' }).kind).toBe('not-run');
    expect(
      outcomeOf({
        kind: 'ran',
        recordId: 'r',
        checkRunId: 'c',
        exit: null,
        failing: [],
        verdict: { kind: 'no-verdict', reason: 'env' },
      } as never).kind,
    ).toBe('not-run');
  });

  it('the excerpt keeps the lines naming an error', () => {
    expect(excerptOf('header\nsrc/a.ts(1,14): error TS2322: bad\n\nfooter\n')).toBe(
      'src/a.ts(1,14): error TS2322: bad',
    );
    expect(excerptOf('one\ntwo\n')).toBe('one | two');
  });

  it('F-196: warnings ahead of the errors do not push the errors out of the excerpt', () => {
    const log = [
      ...Array.from({ length: 8 }, (_, i) => `a.ts(${i},1): warning TS6133: unused ${i}`),
      'a.ts(9,1): error TS2322: bad',
    ].join('\n');
    expect(excerptOf(log)).toBe('a.ts(9,1): error TS2322: bad');
    expect(excerptOf('x: warning one\nplain')).toBe('x: warning one');
  });

  it('F-194: the excerpt masks a secret and caps a line at 300 chars and the lines at 6', () => {
    const key = 'sk-ant-api03-' + 'A'.repeat(40);
    const masked = excerptOf(`error: token ${key} rejected`);
    expect(masked).not.toContain(key);
    const long = excerptOf(`error ${'x'.repeat(900)}`);
    expect(long.length).toBeLessThanOrEqual(300);
    const many = excerptOf(Array.from({ length: 12 }, (_, i) => `error ${i}`).join('\n'));
    expect(many.split(' | ')).toHaveLength(6);
  });

  it('F-195: an empty selects list means the whole repository, a non-empty one still selects', () => {
    const r = registry([entry({ id: 'all', unit: 'project', selects: [] })]);
    expect(staticAsks(r, ['a'])).toEqual([{ checkId: 'all', unit: '.' }]);
  });

  it('FP-2: a selects naming a unit the registry lacks is asked, as compose counts it touched', () => {
    const r = registry([
      entry({ id: 'gone', unit: 'project', selects: ['renamed'] }),
      entry({ id: 'mixed', unit: 'project', selects: ['renamed', 'b'] }),
      entry({ id: 'known', unit: 'project', selects: ['b'] }),
    ]);
    // Сомнение не ослабляет шлюз (`compose.inChangedClosure`): неизвестная единица в выборке — проверка идёт.
    expect(staticAsks(r, ['a'])).toEqual([
      { checkId: 'gone', unit: '.' },
      { checkId: 'mixed', unit: '.' },
    ]);
    expect(staticAsks(r, ['b']).map((a) => a.checkId)).toEqual(['gone', 'mixed', 'known']);
  });

  it('F-193: replay without a verdict, narrow, running, leased and absent are not run', () => {
    expect(
      outcomeOf({ kind: 'replay', recordId: 'r', verdict: 'pass', exit: 0, header: 'h' }),
    ).toEqual({
      kind: 'green',
    });
    expect(
      outcomeOf({ kind: 'replay', recordId: 'r', verdict: 'pass-flaky', exit: 0, header: 'h' }),
    ).toEqual({ kind: 'green' });
    expect(
      outcomeOf({
        kind: 'replay',
        recordId: 'r',
        verdict: 'none',
        exit: null,
        header: 'h',
      } as never),
    ).toEqual({ kind: 'not-run', why: 'replay without a verdict: h' });
    expect(outcomeOf({ kind: 'narrow', units: ['a', 'b'], reason: 'why' } as never)).toEqual({
      kind: 'not-run',
      why: 'narrowed to a, b: why',
    });
    expect(outcomeOf({ kind: 'running', since: 'T' } as never)).toEqual({
      kind: 'not-run',
      why: 'still running since T',
    });
    expect(outcomeOf({ kind: 'leased' } as never)).toEqual({
      kind: 'not-run',
      why: 'leased to a caller',
    });
    expect(outcomeOf({ kind: 'absent' } as never)).toEqual({ kind: 'not-run', why: 'no record' });
  });
});

/** Ступень над настоящим `delegatedStaticRung`: живая задача — минимум полей, что читает ступень. */
function fakeTask(ended: string | null): LiveTask {
  const signals: unknown[] = [];
  return {
    taskId: 't1',
    state: {
      ended,
      units: { u1: { unitId: 'u1', repoKey: 'r', after: [], branch: 'b' } },
      created: { repos: [{ repoKey: 'r', baseRef: 'base0' }] },
    },
    append: (line: unknown) => signals.push(line),
    signals,
  } as unknown as LiveTask;
}

const rungRegistry = (): CheckRegistry => ({
  units: { a: { paths: ['a'], consumes: [] }, b: { paths: ['b'], consumes: [] } },
  machinery: [],
  checks: [entry({ id: 'types' })],
  rejected: [],
});

const stepCtx = { unitId: 'u1', stepId: 's1', copyDir: 'C:/copy' } as unknown as StepCtx;

function portOf(
  requestCheck: (req: unknown) => Promise<unknown>,
  over: Partial<StaticPort> = {},
): StaticPort {
  return {
    scope: async () =>
      ({ registry: { value: rungRegistry() }, changedUnits: ['a', 'b'] }) as unknown as CheckScope,
    service: async () =>
      ({ value: { requestCheck, log: () => ({ unknown: 'none' }) } }) as unknown as Awaited<
        ReturnType<StaticPort['service']>
      >,
    ...over,
  };
}

describe('stage 18 WP4: the rung over a live task', () => {
  it('F-32: an ended task asks no check and the rung names "task ended"', async () => {
    const calls: unknown[] = [];
    const task = fakeTask('cancelled');
    const got = await delegatedStaticRung(
      task,
      stepCtx,
      portOf(async (req) => {
        calls.push(req);
        return { kind: 'running', since: '0' };
      }),
      { waitMs: 400, pollMs: 5 },
    );
    expect(calls).toHaveLength(0);
    expect(got.refusal).toBeUndefined();
    expect(got.facts.static).toBe('not run');
    expect(JSON.stringify(got.facts.staticNotRun)).toContain('task ended (cancelled)');
  });

  it('F-32: one deadline for the whole rung, not one per check', async () => {
    let clock = 0;
    let calls = 0;
    const got = await delegatedStaticRung(
      fakeTask(null),
      stepCtx,
      portOf(async () => {
        calls += 1;
        clock += 100;
        return { kind: 'running', since: '0' };
      }),
      { waitMs: 250, pollMs: 1, now: () => clock },
    );
    // два вопроса (a, b): общий срок 250 мс съедает первая проверка (3 запроса), вторая спросит раз.
    expect(calls).toBeLessThanOrEqual(4);
    expect(got.facts.static).toBe('not run');
  });

  it('F-137: a throwing check entry is named not run, never an exception', async () => {
    const task = fakeTask(null);
    const scopeThrows = await delegatedStaticRung(
      task,
      stepCtx,
      portOf(async () => ({}), {
        scope: async () => {
          throw new Error('queue down');
        },
      }),
    );
    expect(scopeThrows.facts.static).toMatch(/^not run: check entry failed: queue down/);
    const serviceThrows = await delegatedStaticRung(
      task,
      stepCtx,
      portOf(async () => ({}), {
        service: async () => {
          throw new Error('no service');
        },
      }),
    );
    expect(serviceThrows.facts.static).toMatch(/check entry failed: no service/);
    const requestThrows = await delegatedStaticRung(
      task,
      stepCtx,
      portOf(async () => {
        throw new Error('boom');
      }),
    );
    expect(requestThrows.refusal).toBeUndefined();
    expect(JSON.stringify(requestThrows.facts.staticNotRun)).toContain('check entry failed: boom');
  });

  it('F-197: a long red does not cut a later red out of the reason, and a secret is masked', async () => {
    const key = 'sk-ant-api03-' + 'B'.repeat(40);
    const got = await delegatedStaticRung(
      fakeTask(null),
      stepCtx,
      portOf(
        async () => ({
          kind: 'ran',
          recordId: 'rec',
          checkRunId: 'c',
          exit: 1,
          failing: [{ name: `${key} ${'q'.repeat(3000)}` }],
          verdict: { kind: 'fail', reason: 'red' },
        }),
        {},
      ),
    );
    expect(got.refusal?.reason).toContain('types@a red');
    expect(got.refusal?.reason).toContain('types@b red');
    expect(got.refusal?.reason).not.toContain(key);
  });
});

describe('stage 18 review F-33: the hook behind an earlier refusal', () => {
  /** Задача с набором, где есть тройка роли `implement`, и шагом-делегатом через `routing`. */
  const delegatedTask = (): LiveTask => {
    const task = fakeTask(null) as unknown as { state: Record<string, unknown> };
    task.state.created = {
      repos: [{ repoKey: 'r', baseRef: 'base0' }],
      allowedRoutes: [{ roles: ['implement'] }],
    };
    return task as unknown as LiveTask;
  };
  const delegateStep = {
    ...stepCtx,
    routing: { tier: { ok: true, applied: 'lowered', delegation: { delegated: true } } },
  } as unknown as StepCtx;
  const asked: string[] = [];
  const hooksOver = () =>
    delegationStaticHooks({
      registry: { live: () => delegatedTask() } as never,
      verifier: {
        queue: portOf(async (req) => {
          asked.push(JSON.stringify(req));
          return {
            kind: 'ran',
            recordId: 'rec',
            checkRunId: 'c',
            exit: 0,
            failing: [],
            verdict: { kind: 'pass' },
          };
        }),
      },
    });

  it('an earlier refusal (the ownership court) means no real check runs on the refused step', async () => {
    asked.length = 0;
    const refused = {
      ok: false as const,
      stop: 'step' as const,
      code: 'ownership',
      reason: '1 of 2 changed files outside own paths',
    };
    // Обход крючков настоящий (`hooks.postStep`): ступень стоит за крючком суда владения.
    const ownership: ConductorHooks = {
      postStep: async () => ({ verdict: refused, facts: {} }),
    };
    const got = await postStep([ownership, hooksOver()], delegateStep, null);
    expect(asked).toEqual([]);
    expect(got.verdict).toEqual(refused);
  });

  it('control: with no earlier refusal the same step asks its checks', async () => {
    asked.length = 0;
    await hooksOver().postStep!(delegateStep, null);
    expect(asked.length).toBeGreaterThan(0);
  });
});

const AWS_KEY = 'AKIA' + 'ABCDEFGHIJKLMNOP';

describe('stage 18 fix loop w2: a secret cut at the edge, the reason bound, the lint summary', () => {
  it('F-07: the excerpt masks a key before the line cut, at every cut position around the edge', () => {
    for (let n = 260; n <= 300; n += 1) {
      const out = excerptOf(`error ${'q'.repeat(n)} ${AWS_KEY}`);
      expect(out, `n=${n}`).not.toContain('AKIA');
    }
  });

  it('F-07: the refusal reason masks a key before the share cut, at every cut position around the edge', async () => {
    for (let n = 900; n <= 960; n += 1) {
      const got = await delegatedStaticRung(
        fakeTask(null),
        stepCtx,
        portOf(async () => ({
          kind: 'ran',
          recordId: 'rec',
          checkRunId: 'c',
          exit: 1,
          failing: [{ name: `${'q'.repeat(n)} ${AWS_KEY}` }],
          verdict: { kind: 'fail', reason: 'red' },
        })),
      );
      expect(got.refusal?.reason, `n=${n}`).not.toContain('AKIA');
    }
  });

  const manyUnits = (count: number): StaticPort => {
    const units = Array.from({ length: count }, (_, i) => `u${i}`);
    return portOf(
      async () => ({
        kind: 'ran',
        recordId: 'rec',
        checkRunId: 'c',
        exit: 1,
        failing: [{ name: 'some failing check name '.repeat(8) }],
        verdict: { kind: 'fail', reason: 'red' },
      }),
      {
        scope: async () =>
          ({
            registry: {
              value: {
                units: Object.fromEntries(units.map((u) => [u, { paths: [u], consumes: [] }])),
                machinery: [],
                checks: [entry({ id: 'types' })],
                rejected: [],
              },
            },
            changedUnits: units,
          }) as unknown as CheckScope,
      },
    );
  };

  it('F-51: 30 reds stay inside 2000 chars and every red is named; 100 reds stay inside too', async () => {
    const thirty = await delegatedStaticRung(fakeTask(null), stepCtx, manyUnits(30));
    const reason = thirty.refusal?.reason ?? '';
    expect(reason.length).toBeLessThanOrEqual(2000);
    for (let i = 0; i < 30; i += 1) expect(reason, `u${i}`).toContain(`types@u${i} red`);
    const hundred = await delegatedStaticRung(fakeTask(null), stepCtx, manyUnits(100));
    const long = hundred.refusal?.reason ?? '';
    expect(long.length).toBeLessThanOrEqual(2000);
    expect(long).toContain('types@u0 red');
    expect(long).toContain('types@u99 red');
    // Когда не хватает и на имена всех, перечисляются первые, остальные названы числом.
    const huge = await delegatedStaticRung(fakeTask(null), stepCtx, manyUnits(400));
    const capped = huge.refusal?.reason ?? '';
    expect(capped.length).toBeLessThanOrEqual(2000);
    expect(capped).toContain('types@u0 red');
    expect(capped).toMatch(/\(\+\d+ more\)$/);
  });

  it('F-51: two long reds still get a share each', async () => {
    const got = await delegatedStaticRung(fakeTask(null), stepCtx, manyUnits(2));
    const reason = got.refusal?.reason ?? '';
    expect(reason.length).toBeLessThanOrEqual(2000);
    expect(reason).toContain('types@u0 red');
    expect(reason).toContain('types@u1 red');
  });

  it('F-216: the linter summary "0 errors, N warnings" does not push the warning lines out of the excerpt', () => {
    const log = [
      'a.ts: warning no-unused-vars',
      'b.ts: warning no-console',
      'x 2 problems (0 errors, 2 warnings)',
    ].join('\n');
    expect(excerptOf(log)).toContain('a.ts: warning no-unused-vars');
    expect(excerptOf(log)).toContain('b.ts: warning no-console');
    // Настоящая ошибка по-прежнему выигрывает у предупреждений.
    expect(excerptOf(`${log}\nc.ts: error TS1`)).toBe('c.ts: error TS1');
  });

  it('F-217: a thrown message of the check entry is masked in the not-run reason', async () => {
    const got = await delegatedStaticRung(
      fakeTask(null),
      stepCtx,
      portOf(async () => ({}), {
        scope: async () => {
          throw new Error(`token ${AWS_KEY} rejected`);
        },
      }),
    );
    expect(String(got.facts.static)).toMatch(/^not run: check entry failed: /);
    expect(String(got.facts.static)).not.toContain('AKIA');
  });
});

describe('stage 18 review F-50: the order of the L3 zone is enforced by the wiring, not by the array position', () => {
  const wiringDeps = (): { deps: ConductorWiringDeps; close: () => void } => {
    const layout = layoutOf(join(tempDir('zone-order-'), 'home'));
    const registry = createTaskRegistry(layout.tasks, journalDeps());
    return {
      deps: {
        registry,
        layout,
        verifier: buildVerifierWiring({ registry, layout }),
        road: {} as SessionRoad,
        note: () => undefined,
        loop: false,
      },
      close: () => registry.closeAll(),
    };
  };

  it('the real zone list keeps L3 behind the split zone (ownership court and L4)', () => {
    expect(() => assertZoneOrder(ZONE_ORDER)).not.toThrow();
    expect(ZONE_ORDER.indexOf(delegationStaticHooks)).toBeGreaterThan(
      ZONE_ORDER.indexOf(splitHooks),
    );
  });

  it('startConductor over the real wiring refuses a list where L3 and the split zone swap', async () => {
    const { deps, close } = wiringDeps();
    try {
      const swapped = ZONE_ORDER.map((z) =>
        z === splitHooks ? delegationStaticHooks : z === delegationStaticHooks ? splitHooks : z,
      );
      expect(() => startConductor(deps, swapped)).toThrow(/delegationStaticHooks/);
      const handle = startConductor(deps);
      expect(handle.hooks).toHaveLength(ZONE_ORDER.length);
      await handle.stop();
    } finally {
      close();
    }
  });
});
