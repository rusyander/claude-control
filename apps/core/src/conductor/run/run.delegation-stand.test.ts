import {
  startDelegationStub,
  type DelegationStub,
} from '@agentdeck/stub-model/scenarios/delegation';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  QWEN_MECHANICAL,
  launchTriples,
  leadOn,
  runLane,
} from './__fixtures__/delegation-lanes.ts';
import {
  DELEGATE_MODEL,
  PIECE,
  StubModelPort,
  runDelegation,
  runThenStop,
  tierRows,
  wiringHooks,
  type DelegationRun,
  type StubWire,
} from './__fixtures__/delegation-stand.ts';

/**
 * Сам стенд делегирования (F-152, F-258, F-259, F-260–F-262): его отказ — ошибка теста, а не поведение
 * продукта; заглушка не переживает брошенный прогон. Строки стенда прячутся за `task=done`, поэтому
 * проверяется именно то, что `runDelegation` и `runLane` бросают, и что сервер заглушки закрыт.
 */

const started = vi.hoisted(() => [] as DelegationStub[]);
vi.mock('@agentdeck/stub-model/scenarios/delegation', async (original) => {
  const real = await original<typeof import('@agentdeck/stub-model/scenarios/delegation')>();
  return {
    ...real,
    startDelegationStub: async (...args: Parameters<typeof real.startDelegationStub>) => {
      const stub = await real.startDelegationStub(...args);
      started.push(stub);
      return stub;
    },
  };
});

// Жребий пробы закреплён: корзина 0 у каждой единицы с ненулевой долей пробы. Остальные руки
// (удержание, заморозка, потолок) — настоящие.
vi.mock('../../economy/learned/lowering.ts', async (original) => {
  const real = await original<typeof import('../../economy/learned/lowering.ts')>();
  return {
    ...real,
    loweringArmOf: (...args: Parameters<typeof real.loweringArmOf>) =>
      args[0].state === 'probing' && args[0].probeShare > 0
        ? { arm: 'lowered' as const, probe: true, holdout: false, bucket: 0 }
        : real.loweringArmOf(...args),
  };
});

let run: DelegationRun | null = null;
afterEach(async () => {
  await run?.stub.close();
  run = null;
  await Promise.all(started.map((stub) => stub.close().catch(() => undefined)));
  started.length = 0;
});

const closed = async (stub: DelegationStub): Promise<boolean> =>
  fetch(stub.url).then(
    () => false,
    () => true,
  );

describe('delegation stand: its own refusals are loud (F-152, F-260, F-261)', () => {
  it('F-152 a delegate on its CLI login the stand has no dialect for is refused up front, not rolled back to D', async () => {
    await expect(
      runDelegation({ delegateCli: 'codex', delegateRoute: 'cli-login', untilMs: 2_000 }),
    ).rejects.toThrow(/no login dialect for codex/);
    await expect(runDelegation({ defaultCli: 'codex', untilMs: 2_000 })).rejects.toThrow(
      /no login dialect for codex/,
    );
  });

  it('F-261 a session the stand cannot route is a recorded stand fault, never a throw out of the port into the conductor', () => {
    const wire: StubWire = {
      url: 'http://127.0.0.1:1',
      adapters: {},
      bindings: {},
      kinds: {},
      copyDir: null,
      edits: {},
      timeoutMs: 100,
      faults: [],
    };
    const port = new StubModelPort({} as never, wire);
    port.task = {
      state: {
        steps: { st1: { stepDefId: 'work', round: 0 } },
        sessions: {
          s1: { adapter: 'codex', route: { kind: 'cli-login', id: 'x' }, modelAsked: null },
        },
      },
    } as never;
    port.sessions.set('s1', { stepId: 'st1', ended: false, sends: [] } as never);
    expect(() => port.send('s1', 'hi', 'cmd1')).not.toThrow();
    expect(wire.faults).toEqual(['stand: no login dialect for codex']);
  });

  it('F-260 a failed edit write is a stand error, not a silent model', async () => {
    await expect(
      runDelegation({
        edits: { 'work:0': { [`${PIECE}/under-a-file.ts`]: 'x' } },
        untilMs: 3_000,
      }),
    ).rejects.toThrow(/stand fault: .*(ENOTDIR|EEXIST|not a directory)/i);
  });
});

describe('delegation stand: the probe lottery is closed unless a test opts in', () => {
  const probeReasons = (r: DelegationRun): string[] =>
    tierRows(r)
      .filter((t) => t.stepDefId === 'work')
      .flatMap((t) => t.reasons)
      .filter((x) => x.includes('probe arm'));

  it('every unit would fall in the probe bucket, yet the stand keeps the unit at the ceiling', async () => {
    run = await runDelegation({ unitRole: 'implement' });
    expect(run.stand.task.state.task).toBe('done');
    expect(probeReasons(run)).toEqual([]);
  });

  it('probe: true brings the real lottery back, the bucket is named in the tier row', async () => {
    run = await runDelegation({ unitRole: 'implement', probe: true });
    expect(run.stand.task.state.task).toBe('done');
    expect(probeReasons(run).join('\n')).toContain('probe arm, bucket 0');
  });

  // F-166: стенд дорожек строит экономику тем же путём, что `runDelegation`.
  it('F-166 the lanes stand closes the lottery too: an implement unit stays at the ceiling', async () => {
    const lane = await runLane({
      routes: launchTriples({ enabled: true, allow: [QWEN_MECHANICAL] }),
      lead: leadOn(),
      unitRole: 'implement',
    });
    expect(lane.stand.task.state.task).toBe('done');
    expect(probeReasons(lane)).toEqual([]);
  });

  it('F-166 the lanes stand with probe: true brings the real lottery back', async () => {
    const lane = await runLane({
      routes: launchTriples({ enabled: true, allow: [QWEN_MECHANICAL] }),
      lead: leadOn(),
      unitRole: 'implement',
      probe: true,
    });
    expect(lane.stand.task.state.task).toBe('done');
    expect(probeReasons(lane).join('\n')).toContain('probe arm, bucket 0');
  });
});

describe('delegation stand: a thrown run closes the stub (F-259, F-262)', () => {
  it('F-262 runDelegation: a throwing drive leaves no live server', async () => {
    await expect(
      runDelegation({
        drive: async () => {
          throw new Error('drive boom');
        },
      }),
    ).rejects.toThrow('drive boom');
    expect(started).toHaveLength(1);
    expect(await closed(started[0]!)).toBe(true);
  });

  it('F-262 runDelegation: a task that never ends (until times out) leaves no live server', async () => {
    await expect(runDelegation({ model: { 'work:0': 'hold' }, untilMs: 300 })).rejects.toThrow(
      'until: condition not reached',
    );
    expect(await closed(started[0]!)).toBe(true);
  });

  it('F-259 runLane: a throwing wait leaves no live server', async () => {
    await expect(
      runLane({
        routes: launchTriples({ enabled: true, allow: [QWEN_MECHANICAL] }),
        lead: leadOn(),
        until: () => {
          throw new Error('lane boom');
        },
      }),
    ).rejects.toThrow('lane boom');
    expect(started).toHaveLength(1);
    expect(await closed(started[0]!)).toBe(true);
  });
});

describe('delegation stand: end of a run (F-279, F-280)', () => {
  const standOf = (stop: () => Promise<void>): never => ({ stop }) as never;

  it('F-279 a stand fault that arrives after the end condition (in the settle time) is thrown, not lost', async () => {
    const faults: string[] = [];
    let stopped = false;
    const s = standOf(async () => {
      stopped = true;
    });
    await expect(
      runThenStop(s, faults, async () => {
        faults.push('late: no login dialect for codex');
      }),
    ).rejects.toThrow('stand fault: late: no login dialect for codex');
    expect(stopped).toBe(true);
  });

  it('F-280 a stop that throws does not replace the error the test needs; alone it is thrown', async () => {
    const boom = standOf(async () => {
      throw new Error('stop boom');
    });
    await expect(
      runThenStop(boom, [], async () => {
        throw new Error('until: condition not reached');
      }),
    ).rejects.toThrow('until: condition not reached');
    await expect(runThenStop(boom, [], async () => undefined)).rejects.toThrow('stop boom');
  });

  it('a clean run with no fault returns', async () => {
    await expect(
      runThenStop(
        standOf(async () => undefined),
        [],
        async () => undefined,
      ),
    ).resolves.toBeUndefined();
  });
});

describe('delegation stand: per-model wait (F-276)', () => {
  it('a stalled delegate is cut at its own short deadline while the run-wide deadline stays long', async () => {
    const stub = await startDelegationStub({
      models: [DELEGATE_MODEL],
      plan: { [DELEGATE_MODEL]: { 'work:0': 'stall' } },
    });
    const wire: StubWire = {
      url: stub.url,
      adapters: {},
      bindings: {},
      kinds: {},
      copyDir: null,
      edits: {},
      timeoutMs: 20_000,
      timeoutByModel: { [DELEGATE_MODEL]: 150 },
      faults: [],
    };
    const port = new StubModelPort({ model: { 'work:0': 'hold' } } as never, wire);
    port.task = {
      state: {
        steps: { st1: { stepDefId: 'work', round: 0 } },
        sessions: {
          s1: {
            adapter: 'claude',
            route: { kind: 'cli-login', id: 'r' },
            modelAsked: DELEGATE_MODEL,
          },
        },
      },
      append: () => undefined,
    } as never;
    port.sessions.set('s1', {
      stepId: 'st1',
      on: { turnEnded: () => undefined },
      ended: false,
      sends: [],
    } as never);
    await port.send('s1', 'brief', 'cmd1');
    const deadline = Date.now() + 3_000;
    while (!stub.stub.requests[0]?.aborted && Date.now() < deadline)
      await new Promise((r) => setTimeout(r, 20));
    expect(stub.stub.requests[0]?.aborted).toBe(true);
    expect(wire.faults).toEqual([]);
  });
});

describe('delegation stand: hooks (F-258)', () => {
  it('the wiring hooks carry preStep (the hand-off base) and postStep, for the stand and the lanes alike', () => {
    const [first] = wiringHooks(() => null as never, 'unused', null);
    expect(typeof first?.preStep).toBe('function');
    expect(typeof first?.postStep).toBe('function');
  });
});
