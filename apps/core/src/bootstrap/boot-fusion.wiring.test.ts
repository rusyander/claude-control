import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Route } from '@agentdeck/contracts/core/routes';
import { defaultPlatformTransport } from '@agentdeck/contracts/platform-transport';
import { describe, expect, it } from 'vitest';
import { createAdapterRegistry } from '../adapters/index.ts';
import type { NetFetch } from '../platform/net/net.types.ts';
import { createApiKeyRoute } from '../routes/api-key/api-key.ts';
import { createGatewayRoute } from '../routes/gateway/gateway.ts';
import { createTaskRegistry } from '../conductor/tasks.ts';
import { deps as journalDeps, tempDir } from '../journal/__fixtures__/journal-harness.ts';
import { layoutOf } from '../platform/core-home.ts';
import { createCliLoginRoute } from '../routes/cli-login/cli-login.ts';
import { createRouteRegistry } from '../routes/registry.ts';
import type { SessionRoad } from './session-road.ts';
import { buildVerifierWiring } from './verifier-wiring/index.ts';
import type { ConductorWiringDeps } from './conductor-wiring/conductor-wiring.types.ts';
import { splitEnvFor } from './conductor-wiring/split.ts';

/**
 * Проводка слияния планов (этап 18, P229a): набор новой задачи берётся тем же путём, что у оценки
 * (`splitEnvFor(deps).allowedRoutes`), из настройки ведущего в файле ядра. Включённое слияние уровня
 * машины кладёт планировщику тройку с ролью `plan`; проект, выключивший его, — не кладёт.
 */

/** Платные маршруты, ЗАРЕГИСТРИРОВАННЫЕ в реестре: фильтр набора запуска виден только на них (F-41). */
const PAID_ROUTES = (): Route[] => [
  createGatewayRoute({
    profile: {
      id: 'corp',
      title: 'Corp',
      driver: 'openai-compat',
      baseUrl: 'http://127.0.0.1:9',
      enabled: true,
      mode: 'required',
      budgetUsd: 0,
      defaultModel: '',
      consumerModels: {},
      modelMap: {},
      caCertPath: '',
      transport: defaultPlatformTransport(),
    },
    credentialPresent: () => true,
    fetch: globalThis.fetch as NetFetch,
    probeTimeoutMs: 50,
  }),
  createApiKeyRoute({
    profile: {
      routeId: 'api-key:anthropic',
      baseUrl: 'http://127.0.0.1:9',
      apiKind: 'anthropic',
      storeId: 'anthropic',
      keyChannel: 'hop-injected',
    },
    credentialPresent: () => true,
    fetch: globalThis.fetch as NetFetch,
    probeTimeoutMs: 50,
  }),
];

function envWith(lead: unknown) {
  const layout = layoutOf(join(tempDir('boot-fusion-'), 'home'));
  mkdirSync(dirname(layout.config), { recursive: true });
  writeFileSync(layout.config, JSON.stringify({ v: 1, lead }));
  const registry = createTaskRegistry(layout.tasks, journalDeps());
  const routes = createRouteRegistry([
    createCliLoginRoute({ id: 'claude' }),
    createCliLoginRoute({ id: 'qwen' }),
    ...PAID_ROUTES(),
  ]);
  const deps: ConductorWiringDeps = {
    registry,
    layout,
    verifier: buildVerifierWiring({ registry, layout }),
    road: {} as SessionRoad,
    note: () => undefined,
    loop: false,
    adapters: createAdapterRegistry(),
    routes,
  };
  return { env: splitEnvFor(deps), routes, close: () => registry.closeAll() };
}

const FUSION_ON = { enabled: true, planners: [{ adapter: 'qwen' }] };

describe('stage 18 P229a boot wiring: fusion planners reach the launch set', () => {
  it('machine fusion on: the qwen login carries the plan role; the project that turned it off does not', () => {
    const { env, close } = envWith({
      defaults: { fusion: FUSION_ON },
      projects: { off: { fusion: { enabled: false, planners: [] } } },
    });
    try {
      const qwen = (repoKey?: string) =>
        env
          .allowedRoutes(repoKey)
          .routes.find((r) => r.adapter === 'qwen' && r.route.kind === 'cli-login');
      expect(qwen()?.roles).toEqual(['cross-review', 'plan']);
      expect(qwen('r1')?.roles).toEqual(['cross-review', 'plan']);
      expect(qwen('off')?.roles).toEqual(['cross-review']);
    } finally {
      close();
    }
  });

  it('F-181: enabled with no planners, a planner equal to D, one on an unknown route and one on a paid route add no plan triple', () => {
    const cases: { adapter: string; route?: string }[][] = [
      [],
      [{ adapter: 'claude' }],
      [{ adapter: 'qwen', route: 'local:nowhere' }],
      // F-41: оба платных маршрута зарегистрированы в реестре — отсекает только фильтр вида, не «неизвестный».
      [{ adapter: 'qwen', route: 'gateway:corp' }],
      [{ adapter: 'qwen', route: 'api-key:anthropic' }],
    ];
    for (const planners of cases) {
      const { env, routes, close } = envWith({
        defaults: { fusion: { enabled: true, planners } },
      });
      try {
        for (const { route } of planners)
          if (route && !route.startsWith('local:'))
            expect(['gateway', 'api-key']).toContain(routes.get(route)?.kind);
        expect(env.allowedRoutes().routes.some((r) => r.roles?.includes('plan'))).toBe(false);
      } finally {
        close();
      }
    }
  });

  it('nothing written: no plan role anywhere', () => {
    const { env, close } = envWith({});
    try {
      expect(env.allowedRoutes().routes.some((r) => r.roles?.includes('plan'))).toBe(false);
    } finally {
      close();
    }
  });
});
