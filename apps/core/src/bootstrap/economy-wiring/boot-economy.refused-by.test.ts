import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { Route } from '@agentdeck/contracts/core/routes';
import { describe, expect, it } from 'vitest';
import { createAdapterRegistry } from '../../adapters/index.ts';
import { createTaskRegistry } from '../../conductor/tasks.ts';
import { WindowBook } from '../../economy/window/index.ts';
import {
  CREATED,
  deps as journalDeps,
  tempDir,
} from '../../journal/__fixtures__/journal-harness.ts';
import { layoutOf } from '../../platform/core-home.ts';
import { createSessionTokens } from '../../policy/session-tokens/session-tokens.ts';
import { OWN_CAPS } from '../../routes/local/own/route/types.ts';
import { createLiveRouteRegistry } from '../../routes/registry.ts';
import { bootEconomy } from './boot-economy.ts';
import { createContextWiring } from './context.ts';

/**
 * Карта отказов `compat` в сборке экономики ядра (этап 18, P199/P230): `bootEconomy` отдаёт суду
 * `tier` пары `<adapter>@<route>`, которым судья откажет при любой модели, — по настоящему реестру
 * переходников и живому реестру маршрутов. Без этого делегат на своей модели у CLI без канала
 * пределов получал бы вердикт `delegate`, а сеанс не стартовал бы.
 */

/** Своя модель для реестра: судье `compat` нужны только id и возможности маршрута. */
const OWN = { id: 'local:own', kind: 'local', caps: OWN_CAPS } as unknown as Route;

describe('stage 18 boot economy wires the compat refusal map into the tier court (P199/P230)', () => {
  it('routingEnv carries refusedBy from the real adapters and the live route registry, read on every pass', async () => {
    const layout = layoutOf(join(tempDir('boot-refused-by-'), 'home'));
    mkdirSync(join(layout.root, 'cache'), { recursive: true });
    const registry = createLiveRouteRegistry([]);
    const economy = bootEconomy({
      tasksDir: layout.tasks,
      windows: new WindowBook(),
      context: createContextWiring({ homeRoot: layout.root }),
      adapters: createAdapterRegistry(),
      sessionTokens: createSessionTokens('k'.repeat(64)),
      pin: () => ({}),
      now: () => Date.now(),
      routes: () => registry,
    });
    const task = await createTaskRegistry(layout.tasks, journalDeps()).create(CREATED);
    try {
      const refusedBy = () => economy.run.routingEnv!(task).tier?.refusedBy ?? null;
      // Маршрута нет — и отказов нет; маршрут добавлен посреди работы — карта следует за реестром.
      expect(refusedBy()).toEqual({});
      registry.replace([OWN]);
      const map = refusedBy();
      for (const cli of ['codex', 'gemini', 'goose', 'kimi', 'opencode'])
        expect(map?.[`${cli}@local:own`], cli).toBe('window_untellable');
      expect(map?.['claude@local:own']).toBeUndefined();
      expect(map?.['qwen@local:own']).toBeUndefined();
    } finally {
      task.close();
    }
  });
});
