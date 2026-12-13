import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { LearnedKey } from '@agentdeck/contracts/core/economy';
import { describe, expect, it, vi } from 'vitest';
import { createAdapterRegistry } from '../../adapters/index.ts';
import {
  keyOf,
  LEARNED_CACHE_VERSION,
  learnedCachePath,
  type LearnedCache,
} from '../../economy/learned/index.ts';
import { WindowBook } from '../../economy/window/index.ts';
import { tempDir } from '../../journal/__fixtures__/journal-harness.ts';
import { newId } from '../../lib/ids/uuidv7.ts';
import { layoutOf } from '../../platform/core-home.ts';
import { createSessionTokens } from '../../policy/session-tokens/session-tokens.ts';
import { createCliLoginRoute } from '../../routes/cli-login/cli-login.ts';
import { createRouteRegistry } from '../../routes/registry.ts';
import { bootEconomy } from './boot-economy.ts';
import { createContextWiring } from './context.ts';

// Настоящий читатель настройки, обёрнутый счётчиком: считаются чтения, а не вызовы резолвера.
const reads = vi.hoisted(() => ({ count: 0 }));
vi.mock('../../platform/core-config/read.ts', async (original) => {
  const mod = await original<typeof import('../../platform/core-config/read.ts')>();
  return {
    ...mod,
    readCoreConfig: (...args: Parameters<typeof mod.readCoreConfig>) => {
      reads.count += 1;
      return mod.readCoreConfig(...args);
    },
  };
});

/**
 * F-58: вывод класса пробы без записанного класса читает настройку ядра один раз на проход
 * `history()`, а не дважды на каждую пробу; F-239: нечитаемая настройка не сбрасывает прочитанное
 * прошлым проходом на «класс неизвестен».
 */

const PROBES = 60;
const KEY: LearnedKey = {
  project: 'r1',
  stepKind: 'work',
  adapter: 'claude',
  route: 'cli-login:claude',
  model: 'claude-sonnet-4-5',
  role: 'mechanical',
};

function plantUnclassed(tasksDir: string, count: number): void {
  const id = newId();
  mkdirSync(join(tasksDir, id), { recursive: true });
  const steps = Array.from({ length: count }, (_, i) => ({
    key: KEY,
    tokens: 0,
    activeMs: 0,
    turns: 0,
    outcome: 'done' as const,
    lowered: false,
    firstPass: {
      sampleId: `s-${id}-${i}`,
      at: i + 1,
      passed: true,
      rung: 'sonnet·high',
      class: null,
    },
  }));
  const journals: LearnedCache['journals'] = {
    [id]: {
      steps,
      task: {
        taskId: id,
        projects: ['r1'],
        scenarioId: null,
        tokens: 0,
        activeMs: 0,
        outcome: 'done',
      },
      toolMs: {},
    },
  };
  const cache: LearnedCache = { version: LEARNED_CACHE_VERSION, journals, resets: {} };
  writeFileSync(learnedCachePath(dirname(tasksDir)), JSON.stringify(cache));
}

const openEconomy = (layout: ReturnType<typeof layoutOf>) =>
  bootEconomy({
    tasksDir: layout.tasks,
    windows: new WindowBook(),
    context: createContextWiring({ homeRoot: layout.root }),
    adapters: createAdapterRegistry(),
    sessionTokens: createSessionTokens('k'.repeat(64)),
    pin: () => ({}),
    now: () => 1_000_000,
    routes: () => createRouteRegistry([createCliLoginRoute({ id: 'claude' })]),
  });

describe('stage 18 F-58: the class derivation reads the core config once per history pass', () => {
  it('60 probes without a recorded class cost a handful of config reads, not two per probe', async () => {
    const layout = layoutOf(join(tempDir('boot-config-reads-'), 'home'));
    mkdirSync(join(layout.root, 'cache'), { recursive: true });
    writeFileSync(layout.config, JSON.stringify({ lead: { defaults: {} } }));
    plantUnclassed(layout.tasks, PROBES);
    reads.count = 0;
    const economy = openEconomy(layout);
    const table = await economy.history();
    await economy.history();
    // Дать фоновому первому чтению конструктора закончиться: оно тоже считается.
    await new Promise((resolve) => setTimeout(resolve, 100));
    const samples = table?.firstPass?.[keyOf(KEY)] ?? [];
    expect(samples).toHaveLength(PROBES);
    expect(samples.every((s) => s.capabilityBasis === 'inferred')).toBe(true);
    // Конструктор (снятие входов) + не больше чем по одному чтению на проход (три прохода).
    expect(reads.count).toBeLessThanOrEqual(4);
  });

  it('F-239: a config that becomes unreadable keeps the classes read by the last pass, not "unknown"', async () => {
    const layout = layoutOf(join(tempDir('boot-config-held-'), 'home'));
    mkdirSync(join(layout.root, 'cache'), { recursive: true });
    const model = { id: 'my-7b', path: 'my-7b.gguf', sizeBytes: 1, capability: 'strong' };
    writeFileSync(
      layout.config,
      JSON.stringify({ routes: { localOwn: { server: { command: 'srv' }, models: [model] } } }),
    );
    const own: LearnedKey = { ...KEY, adapter: 'claude', route: 'local:own', model: 'my-7b' };
    const id = newId();
    mkdirSync(join(layout.tasks, id), { recursive: true });
    const cache: LearnedCache = {
      version: LEARNED_CACHE_VERSION,
      journals: {
        [id]: {
          steps: [
            {
              key: own,
              tokens: 0,
              activeMs: 0,
              turns: 0,
              outcome: 'done',
              lowered: false,
              firstPass: { sampleId: `s-${id}`, at: 1, passed: true, rung: 'x', class: null },
            },
          ],
          task: {
            taskId: id,
            projects: ['r1'],
            scenarioId: null,
            tokens: 0,
            activeMs: 0,
            outcome: 'done',
          },
          toolMs: {},
        },
      },
      resets: {},
    };
    writeFileSync(learnedCachePath(dirname(layout.tasks)), JSON.stringify(cache));
    const economy = openEconomy(layout);
    const classOf = async () => (await economy.history())?.firstPass?.[keyOf(own)]?.[0]?.capability;
    expect(await classOf()).toBe('strong');
    writeFileSync(layout.config, '{ not json');
    expect(await classOf()).toBe('strong');
    // Читаемый файл без таблицы классов — не сбой чтения: удержанного больше нет, класса нет.
    writeFileSync(layout.config, '{}');
    expect(await classOf()).toBeUndefined();
  });
});
