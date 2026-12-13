import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FusionStub } from '@agentdeck/stub-model/scenarios/fusion';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  C1_UNITS,
  FusionModelPort,
  JUDGE_MODEL,
  WRITE_TOOL,
  defaultPlan,
  planBody,
  runFusion,
} from './__fixtures__/fusion-stand.ts';
import { fusionWithTools, startFusionStub } from '@agentdeck/stub-model/scenarios/fusion';

/**
 * Сам стенд слияния (F-264–F-266): повторная отправка не даёт второго хода, отказ стенда не прячется
 * за «модель молчит», брошенный прогон не оставляет сервер заглушки живым.
 */

const started = vi.hoisted(() => [] as FusionStub[]);
vi.mock('@agentdeck/stub-model/scenarios/fusion', async (original) => {
  const real = await original<typeof import('@agentdeck/stub-model/scenarios/fusion')>();
  return {
    ...real,
    startFusionStub: async (...args: Parameters<typeof real.startFusionStub>) => {
      const stub = await real.startFusionStub(...args);
      started.push(stub);
      return stub;
    },
  };
});

afterEach(async () => {
  await Promise.all(started.map((stub) => stub.close().catch(() => undefined)));
  started.length = 0;
});

const KEY = 'plan-fusion-1:0';

/** Порт над настоящей заглушкой с одним сеансом шага `plan-fusion-1`; ход «держится» (`hold`). */
function portOn(url: string, adapter: string, copyDir: string | null = null) {
  const turnEnded = vi.fn();
  const port = new FusionModelPort({ model: { [KEY]: 'hold' } } as never, {
    url,
    timeoutMs: 1_000,
    retries: {},
    copyDir,
    tools: () => {
      throw new Error('no tools in this test');
    },
  });
  port.task = {
    state: {
      steps: { st1: { stepDefId: 'plan-fusion-1', round: 0 } },
      sessions: {
        s1: { adapter, route: { kind: 'cli-login', id: 'r' }, modelAsked: 'qwen-coder' },
      },
    },
    append: () => undefined,
  } as never;
  port.sessions.set('s1', { stepId: 'st1', on: { turnEnded }, ended: false, sends: [] } as never);
  return { port, turnEnded };
}

/**
 * Ждёт положительное событие по условию (до 10 с), затем короткий запас на лишний ход, которого быть
 * не должно: на загруженной машине ответ заглушки приходит позже фиксированных 300 мс (F-293).
 */
async function settleOn(done: () => boolean, graceMs = 100): Promise<void> {
  const until = Date.now() + 10_000;
  while (!done() && Date.now() < until) await new Promise((r) => setTimeout(r, 10));
  await new Promise((r) => setTimeout(r, graceMs));
}
/** Отрицательная проверка («хода нет») условия не имеет: ждёт фиксированное время. */
const settle = () => new Promise((r) => setTimeout(r, 300));

describe('fusion stand: the port (F-264, F-265)', () => {
  it('F-264 the same send twice (same cmdId) is one turn at the model, not two step_done', async () => {
    const stub = await startFusionStub({ models: ['qwen-coder'], plan: defaultPlan() });
    const { port, turnEnded } = portOn(stub.url, 'qwen');
    await port.send('s1', 'brief', 'cmd1');
    await port.send('s1', 'brief', 'cmd1');
    await settleOn(() => turnEnded.mock.calls.length > 0);
    expect(stub.stub.requests).toHaveLength(1);
    expect(turnEnded).toHaveBeenCalledTimes(1);
  });

  it('F-264 a send to an ended session starts no turn', async () => {
    const stub = await startFusionStub({ models: ['qwen-coder'], plan: defaultPlan() });
    const { port, turnEnded } = portOn(stub.url, 'qwen');
    port.sessions.get('s1')!.ended = true;
    await port.send('s1', 'brief', 'cmd1');
    await settle();
    expect(stub.stub.requests).toHaveLength(0);
    expect(turnEnded).not.toHaveBeenCalled();
  });

  it('F-265 a model that does not answer is recorded as silent, the turn still ends', async () => {
    const { port, turnEnded } = portOn('http://127.0.0.1:1', 'qwen');
    await port.send('s1', 'brief', 'cmd1');
    await settleOn(() => turnEnded.mock.calls.length > 0);
    expect(port.silent).toHaveLength(1);
    expect(port.silent[0]).toContain(KEY);
    expect(port.faults).toEqual([]);
    expect(turnEnded).toHaveBeenCalledTimes(1);
  });

  it('F-265 a stand error in the turn (no dialect for the CLI) is a fault, not a silent model', async () => {
    const { port, turnEnded } = portOn('http://127.0.0.1:1', 'goose');
    await port.send('s1', 'brief', 'cmd1');
    await settleOn(() => turnEnded.mock.calls.length > 0);
    expect(port.faults).toEqual(['fusion stand: no dialect for goose']);
    expect(port.silent).toEqual([]);
    expect(turnEnded).toHaveBeenCalledTimes(1);
  });
});

describe('fusion stand: a write path stays inside the copy (F-281)', () => {
  it('a path with .. or an absolute path is a stand fault and writes nothing; an inside path is written', async () => {
    const root = mkdtempSync(join(tmpdir(), 'fusion-write-'));
    const copy = join(root, 'copy');
    mkdirSync(copy);
    try {
      const call = (path: string) =>
        fusionWithTools([{ name: WRITE_TOOL, args: { path, content: 'x' } }], planBody(C1_UNITS));
      const plan = (path: string) => ({ 'qwen-coder': { [KEY]: call(path) } });
      for (const path of ['../escape.txt', join(root, 'abs.txt')]) {
        const stub = await startFusionStub({ models: ['qwen-coder'], plan: plan(path) });
        const { port, turnEnded } = portOn(stub.url, 'qwen', copy);
        await port.send('s1', 'brief', `cmd-${path}`);
        await settleOn(() => turnEnded.mock.calls.length > 0);
        expect(port.faults.some((f) => f.includes('write path leaves the copy'))).toBe(true);
        expect(port.writes).toEqual([]);
      }
      expect(existsSync(join(root, 'escape.txt'))).toBe(false);
      expect(existsSync(join(root, 'abs.txt'))).toBe(false);

      const stub = await startFusionStub({ models: ['qwen-coder'], plan: plan('src/in.txt') });
      const { port, turnEnded } = portOn(stub.url, 'qwen', copy);
      await port.send('s1', 'brief', 'cmd-in');
      await settleOn(() => turnEnded.mock.calls.length > 0);
      expect(port.writes).toEqual([`${KEY} src/in.txt`]);
      expect(existsSync(join(copy, 'src/in.txt'))).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('fusion stand: a thrown run closes the stub (F-266)', () => {
  it('a task that does not leave estimating before the wait ends leaves no live server', async () => {
    await expect(runFusion({ untilMs: 1, plan: { [JUDGE_MODEL]: {} } })).rejects.toThrow(
      'until: condition not reached',
    );
    expect(started).toHaveLength(1);
    const alive = await fetch(started[0]!.url).then(
      () => true,
      () => false,
    );
    expect(alive).toBe(false);
  });
});
