import { afterEach, describe, expect, it } from 'vitest';
import type { AdapterRegistry, CliAdapter, SessionHandle } from '../../adapters/index.ts';
import type { RunEconomy } from '../../conductor/run/run.types.ts';
import { seedSession } from '../../conductor/model-tools/__fixtures__/seed.ts';
import { writeLibraryScenario } from '../../conductor/scenario/index.ts';
import { createTaskRegistry, type TaskRegistry } from '../../conductor/tasks.ts';
import {
  CREATED,
  deps,
  MINI_SCENARIO,
  tempDir,
} from '../../journal/__fixtures__/journal-harness.ts';
import type { LiveTask } from '../../journal/resume.ts';
import { newId } from '../../lib/ids/uuidv7.ts';
import type { SessionEnd, SessionRoad } from '../session-road.ts';
import { startLoops, type Loops } from './loops.ts';

/**
 * Прикрепление сессии шага, ждущего проверки, судит маршрут шага (`checkingCtx` зовёт `routingEnv`).
 * Это первый `routingEnv` задачи после запуска, и он начинает чтения списков моделей маршрутов:
 * без ожидания готовности экономики до прикрепления суд слота слияния видел бы «ещё не прочитано»
 * и закрывался отказом без повтора (F-123).
 */

const open: { loops: Loops; registry: TaskRegistry }[] = [];
afterEach(async () => {
  for (const s of open.splice(0)) {
    await s.loops.stop();
    s.registry.closeAll();
  }
});

const road = {
  prepare: async () => ({ ok: false, reason: 'test road launches nothing' }) as never,
  launch: async () => ({ ok: false, reason: 'unused' }) as never,
  started: () => undefined,
  contextFor: () => ({}) as never,
  layerInventory: () => null,
  consult: async () => null,
  attach: () => ({
    done: new Promise<void>(() => undefined),
    detach: () => undefined,
    end: async (mode: string) =>
      ({ stop: { how: mode }, found: [], unread: [] }) as unknown as SessionEnd,
  }),
  searchPath: async () => '',
  releaseTask: async () => ({ verified: [], leaks: [], unread: [] }),
  releaseLeases: async () => ({ verified: [], leaks: [], unread: [] }),
} as unknown as SessionRoad;

function liveAdapters(sessionId: string): AdapterRegistry {
  const adapter = {
    id: 'claude',
    reattach: async () => ({
      state: 'live',
      handle: { sessionId } as SessionHandle,
      replayed: 0,
    }),
    send: async () => ({ dup: false }),
    stop: async () => undefined,
  } as unknown as CliAdapter;
  return {
    get: (id) => (id === 'claude' ? adapter : undefined),
    ids: () => ['claude'],
    all: () => [adapter],
  };
}

async function checkingTask(
  registry: TaskRegistry,
): Promise<{ task: LiveTask; sessionId: string }> {
  const task = await registry.create({
    ...CREATED,
    modelCeiling: 'sonnet',
    allowedRoutes: [
      {
        adapter: 'claude',
        route: { kind: 'cli-login', id: 'cli-login:claude' },
        modelPattern: '*',
      },
    ],
  });
  task.append({
    kind: 'task.transition',
    actor: 'core',
    data: { taskId: task.taskId, event: 'launch', from: 'draft', to: 'running' },
  });
  const live = seedSession(task, { stepKind: 'work' });
  task.append({
    kind: 'step.transition',
    actor: 'core',
    stepId: live.stepId,
    data: { stepId: live.stepId, event: 'check', from: 'running', to: 'checking' },
  });
  task.append({
    kind: 'resource.created',
    actor: 'core',
    unitId: live.unitId,
    data: {
      rid: newId(),
      kind: 'copy',
      owner: 'core',
      release: 'task-end',
      ref: JSON.stringify({ worktree: tempDir('loops-copy-'), repo: '/r' }),
    },
  });
  return { task, sessionId: live.sessionId };
}

describe('loops: economy readiness before the reattach of a checking step (F-123)', () => {
  it('economy.ready is awaited before the first routingEnv of the reattached step', async () => {
    const registry = createTaskRegistry(tempDir('loops-er-'), deps());
    const { sessionId } = await checkingTask(registry);
    const order: string[] = [];
    let release: () => void = () => undefined;
    const economy = {
      windows: () => [],
      ready: async () => {
        // Ждёт только первое обращение (исполнитель до прикрепления); остальные — готово сразу.
        if (order.includes('ready:start')) return;
        order.push('ready:start');
        await new Promise<void>((resolve) => (release = resolve));
        order.push('ready:done');
      },
      routingEnv: () => {
        order.push('routingEnv');
        return undefined as never;
      },
    } as unknown as RunEconomy;
    const scenariosDir = tempDir('loops-sc-');
    await writeLibraryScenario(scenariosDir, MINI_SCENARIO);
    const loops = startLoops({
      registry,
      road,
      adapters: liveAdapters(sessionId),
      scenariosDir,
      hooks: [],
      note: () => undefined,
      economy,
      options: { sweepMs: 60_000, pin: () => ({}) },
    });
    open.push({ loops, registry });
    const until = async (probe: () => boolean): Promise<void> => {
      const deadline = Date.now() + 5_000;
      while (!probe()) {
        if (Date.now() > deadline) throw new Error(`timeout; order=${order.join(',')}`);
        await new Promise((r) => setTimeout(r, 10));
      }
    };
    await until(() => order.includes('ready:start'));
    // Пока готовность не наступила, суд маршрута шага не начат: прикрепление ждёт.
    await new Promise((r) => setTimeout(r, 100));
    expect(order).toEqual(['ready:start']);
    release();
    await until(() => order.includes('routingEnv'));
    expect(order.indexOf('ready:done')).toBeLessThan(order.indexOf('routingEnv'));
  });
});
