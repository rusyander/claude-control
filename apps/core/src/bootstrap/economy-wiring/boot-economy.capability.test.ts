import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { LearnedKey } from '@agentdeck/contracts/core/economy';
import { describe, expect, it } from 'vitest';
import { createAdapterRegistry } from '../../adapters/index.ts';
import { createTaskRegistry } from '../../conductor/tasks.ts';
import {
  keyOf,
  LEARNED_CACHE_VERSION,
  learnedCachePath,
  type LearnedCache,
} from '../../economy/learned/index.ts';
import { WindowBook } from '../../economy/window/index.ts';
import {
  CREATED,
  deps as journalDeps,
  tempDir,
} from '../../journal/__fixtures__/journal-harness.ts';
import { newId } from '../../lib/ids/uuidv7.ts';
import { layoutOf } from '../../platform/core-home.ts';
import { createSessionTokens } from '../../policy/session-tokens/session-tokens.ts';
import { createCliLoginRoute } from '../../routes/cli-login/cli-login.ts';
import { createRouteRegistry } from '../../routes/registry.ts';
import type { LeadSection } from '@agentdeck/contracts/core/lead';
import type { TaskFoldState } from '../../journal/reduce/reduce.types.ts';
import { bootEconomy, capabilityResolverOf } from './boot-economy.ts';
import { machineCapabilitiesOf } from './delegation-facts.ts';
import { createContextWiring } from './context.ts';

/**
 * Классы способности в сборке экономики (F-39, F-40): `readLearned` получает класс модели по НЫНЕШНЕЙ
 * таблице — пробы без записанного класса идут в совокупность класса с пометкой `inferred`; а классы
 * маршрутов из конфига доходят до суда `tier` на каждом проходе — правка файла без перезапуска ядра.
 */

const KEY: LearnedKey = {
  project: 'r1',
  stepKind: 'work',
  adapter: 'claude',
  route: 'cli-login:claude',
  model: 'claude-sonnet-4-5',
  role: 'mechanical',
};

function plantUnclassed(tasksDir: string): void {
  const id = newId();
  mkdirSync(join(tasksDir, id), { recursive: true });
  const journals: LearnedCache['journals'] = {
    [id]: {
      steps: [
        {
          key: KEY,
          tokens: 0,
          activeMs: 0,
          turns: 0,
          outcome: 'done',
          lowered: false,
          firstPass: { sampleId: `s-${id}`, at: 1, passed: true, rung: 'sonnet·high', class: null },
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
    // Вид маршрута ядро берёт из реестра (P108), как в сборке ядра: без него фактов поставщика нет.
    routes: () => createRouteRegistry([createCliLoginRoute({ id: 'claude' })]),
  });

describe('stage 18 boot economy resolves capability classes from the current table', () => {
  it('F-39: a sample with no recorded class is read with the class of its model, marked inferred', async () => {
    const layout = layoutOf(join(tempDir('boot-capability-'), 'home'));
    mkdirSync(join(layout.root, 'cache'), { recursive: true });
    plantUnclassed(layout.tasks);
    const economy = openEconomy(layout);
    const table = await economy.history();
    const sample = table?.firstPass?.[keyOf(KEY)]?.[0];
    expect(sample?.capabilityBasis).toBe('inferred');
    // Класс по фактам поставщика (`sonnet` — `strong`), а не любой присутствующий (F-237).
    expect(sample?.capability).toBe('strong');
  });

  it('F-40: a class named in config.json for the own-model route reaches the tier input on the next pass, no restart', async () => {
    const layout = layoutOf(join(tempDir('boot-capability-live-'), 'home'));
    mkdirSync(join(layout.root, 'cache'), { recursive: true });
    const classOf = (capability: 'light' | 'strong') =>
      writeFileSync(
        layout.config,
        JSON.stringify({
          routes: {
            localOwn: {
              server: { command: 'srv' },
              models: [{ id: 'm1', path: 'm1.gguf', sizeBytes: 1, capability }],
            },
          },
        }),
      );
    classOf('light');
    const economy = openEconomy(layout);
    const task = await createTaskRegistry(layout.tasks, journalDeps()).create(CREATED);
    try {
      const declared = () => economy.run.routingEnv!(task).tier?.routeCapabilities;
      expect(declared()).toEqual({ 'local:own': { m1: 'light' } });
      classOf('strong');
      expect(declared()).toEqual({ 'local:own': { m1: 'strong' } });
    } finally {
      task.close();
    }
  });
});

describe('stage 18 F-147 / F-164: the probe class takes the same effective class rows as the tier judge', () => {
  const rows = [{ model: 'my-7b', capability: 'strong' }];
  const withDelegation = (delegation: object) => ({ delegation });
  const resolverOf = (lead: LeadSection) =>
    capabilityResolverOf(() => ({ lead, routes: undefined }), {
      adapters: createAdapterRegistry(),
    });

  it('a class row of the project counts for the probes of that project and not for another', () => {
    const resolve = resolverOf({
      projects: { p: { delegation: { enabled: true, capabilities: rows } } },
    } as unknown as LeadSection);
    expect(resolve('claude', 'local:own', 'my-7b', 'p')).toBe('strong');
    expect(resolve('claude', 'local:own', 'my-7b', 'other')).toBe('unknown');
    expect(resolve('claude', 'local:own', 'my-7b')).toBe('unknown');
  });

  it('the block of the project replaces the block of the machine as a whole, as for the judge', () => {
    const lead = {
      defaults: withDelegation({ enabled: true, capabilities: rows }),
      projects: { p: { delegation: { enabled: true, capabilities: [] } } },
    } as unknown as LeadSection;
    const resolve = resolverOf(lead);
    expect(resolve('claude', 'local:own', 'my-7b', null)).toBe('strong');
    expect(resolve('claude', 'local:own', 'my-7b', 'p')).toBe('unknown');
  });

  it('the rows are the ones the tier judge reads for the unit of the same repository', () => {
    const lead = {
      defaults: withDelegation({ enabled: true, capabilities: rows }),
      projects: {
        p: {
          delegation: { enabled: true, capabilities: [{ model: 'my-7b', capability: 'light' }] },
        },
      },
    } as unknown as LeadSection;
    const state = {
      created: { defaultAdapter: 'claude' },
      units: { u: { repoKey: 'p' } },
    } as unknown as TaskFoldState;
    const judged = machineCapabilitiesOf(state, { stepId: 's', unitId: 'u' } as never, {
      leadSection: () => lead,
    }).machineCapabilities;
    expect(judged).toEqual([{ model: 'my-7b', capability: 'light' }]);
    expect(resolverOf(lead)('claude', 'local:own', 'my-7b', 'p')).toBe('light');
  });
});
