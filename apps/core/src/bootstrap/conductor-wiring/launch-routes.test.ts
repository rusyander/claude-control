import { fusionSchema } from '@agentdeck/contracts/core/fusion';
import { delegationSchema } from '@agentdeck/contracts/core/lead';
import { describe, expect, it } from 'vitest';
import { createAdapterRegistry } from '../../adapters/index.ts';
import { createCliLoginRoute } from '../../routes/cli-login/cli-login.ts';
import { createRouteRegistry } from '../../routes/registry.ts';
import { defaultAdapterOf, droppedRowsOf, launchRouteSet } from './launch-routes.ts';

/**
 * Разрешения делегирования в наборе запуска (этап 18, P2): строка «Qwen Code через свой вход»
 * (разрешение без маршрута) — тройка входа Qwen со своими ролями; выключенное делегирование
 * оставляет входу только второе ревью; «реализация» входит, только когда `delegation.implement`.
 */

const routes = createRouteRegistry([
  createCliLoginRoute({ id: 'claude' }),
  createCliLoginRoute({ id: 'qwen' }),
]);
const adapters = createAdapterRegistry();

function qwenLogin(delegation: unknown) {
  const set = launchRouteSet({ adapters, routes, delegation: delegationSchema.parse(delegation) });
  expect(set.defaultAdapter).toBe('claude');
  return set.routes.find((r) => r.adapter === 'qwen' && r.route.kind === 'cli-login');
}

describe('launch routes: delegation grants on a CLI login (stage 18 P2)', () => {
  it('Qwen Code on its own login granted mechanical: the login triple carries mechanical and cross-review', () => {
    const got = qwenLogin({ enabled: true, allow: [{ adapter: 'qwen', roles: ['mechanical'] }] });
    expect(got).toEqual({
      adapter: 'qwen',
      route: { kind: 'cli-login', id: 'cli-login:qwen' },
      modelPattern: '*',
      roles: ['mechanical', 'cross-review'],
    });
  });

  it('delegation off: the grant is not read, the login keeps the second review only', () => {
    const got = qwenLogin({ enabled: false, allow: [{ adapter: 'qwen', roles: ['mechanical'] }] });
    expect(got?.roles).toEqual(['cross-review']);
  });

  it('implement enters only with delegation.implement', () => {
    const allow = [{ adapter: 'qwen', roles: ['implement'] }];
    expect(qwenLogin({ enabled: true, allow })?.roles).toEqual(['cross-review']);
    expect(qwenLogin({ enabled: true, implement: true, allow })?.roles).toEqual([
      'implement',
      'cross-review',
    ]);
  });
});

describe('launch routes: what a settings row can name (stage 18 F-37, F-148, F-205, F-206)', () => {
  const withPaid = createRouteRegistry([
    createCliLoginRoute({ id: 'claude' }),
    createCliLoginRoute({ id: 'qwen' }),
    {
      id: 'api-key:anthropic',
      kind: 'api-key',
      caps: { dialects: [] },
    } as unknown as ReturnType<typeof createCliLoginRoute>,
    {
      id: 'gateway:corp',
      kind: 'gateway',
      caps: { dialects: [] },
    } as unknown as ReturnType<typeof createCliLoginRoute>,
  ]);
  const setOf = (delegation: unknown, fusion?: unknown) =>
    launchRouteSet({
      adapters,
      routes: withPaid,
      delegation: delegationSchema.parse(delegation),
      ...(fusion ? { fusion: fusionSchema.parse(fusion) } : {}),
    });

  it('F-37: a delegation row or a planner naming an API key or a gateway route adds no triple', () => {
    const allow = ['api-key:anthropic', 'gateway:corp'].map((route) => ({
      adapter: 'qwen',
      route,
      roles: ['mechanical'],
    }));
    const planners = allow.map(({ adapter, route }) => ({ adapter, route }));
    const set = setOf({ enabled: true, allow }, { enabled: true, planners });
    expect(set.routes.filter((r) => ['api-key', 'gateway'].includes(r.route.kind))).toEqual([]);
  });

  it('F-148 F-222: a row naming another CLI login for its adapter adds no triple, grant or planner, and adds no role to the real login', () => {
    const set = setOf(
      {
        enabled: true,
        allow: [{ adapter: 'claude', route: 'cli-login:qwen', roles: ['mechanical'] }],
      },
      { enabled: true, planners: [{ adapter: 'claude', route: 'cli-login:qwen' }] },
    );
    expect(set.routes.some((r) => r.adapter === 'claude' && r.route.id === 'cli-login:qwen')).toBe(
      false,
    );
    // Тройка Qwen — вход как был: только второе ревью, ни механики, ни плана от строки «claude через вход qwen».
    expect(set.routes.find((r) => r.adapter === 'qwen')?.roles).toEqual(['cross-review']);
    expect(set.routes.flatMap((r) => r.roles ?? []).sort()).toEqual(['cross-review']);
  });

  it('F-113: every dropped row is named — paid route, foreign login, unknown route, implement without the flag', () => {
    const input = {
      adapters,
      routes: withPaid,
      delegation: delegationSchema.parse({
        enabled: true,
        allow: [
          { adapter: 'qwen', route: 'gateway:corp', roles: ['mechanical'] },
          { adapter: 'qwen', route: 'api-key:anthropic', roles: ['mechanical'] },
          { adapter: 'claude', route: 'cli-login:qwen', roles: ['mechanical'] },
          { adapter: 'qwen', route: 'local:nowhere', roles: ['mechanical'] },
          { adapter: 'qwen', roles: ['implement'] },
          // Годные строки не названы: вход CLI, роль `cross-review`, реализация при включённом флаге.
          { adapter: 'qwen', roles: ['cross-review'] },
        ],
      }),
      fusion: fusionSchema.parse({
        enabled: true,
        planners: [{ adapter: 'claude', route: 'gateway:corp' }, { adapter: 'qwen' }],
      }),
    };
    expect(
      droppedRowsOf(input).map((d) => `${d.source}:${d.adapter}@${d.route}=${d.reason}`),
    ).toEqual([
      'delegation:qwen@gateway:corp=paid-route',
      'delegation:qwen@api-key:anthropic=paid-route',
      'delegation:claude@cli-login:qwen=foreign-login',
      'delegation:qwen@local:nowhere=unknown-route',
      'delegation:qwen@cli-login:qwen=implement-off',
      'fusion:claude@gateway:corp=paid-route',
    ]);
    // Выключенные разделы не читаются — и не называются.
    expect(
      droppedRowsOf({
        ...input,
        delegation: { ...input.delegation, enabled: false },
        fusion: { ...input.fusion, enabled: false },
      }),
    ).toEqual([]);
    expect(
      droppedRowsOf({ ...input, delegation: { ...input.delegation, implement: true } }).some(
        (d) => d.reason === 'implement-off',
      ),
    ).toBe(false);
  });

  it('F-205: a route unknown to the registry and the triple of D itself add nothing', () => {
    const own = { adapter: 'claude', roles: ['mechanical'] };
    const set = setOf({
      enabled: true,
      allow: [own, { adapter: 'qwen', route: 'local:nowhere', roles: ['mechanical'] }],
    });
    expect(set.routes.filter((r) => r.roles?.includes('mechanical'))).toEqual([]);
  });

  it('F-206: a refused resolution reaches the caller with its code and reasons', () => {
    const set = launchRouteSet({
      adapters,
      routes,
      delegation: delegationSchema.parse({}),
      narrowings: [{ level: 3, source: 'r1: test', kinds: ['gateway'] }],
    });
    expect(set.routes).toEqual([]);
    expect(set.refused?.code).toBe('not_allowed');
    expect(set.refused?.reasons.length).toBeGreaterThan(0);
  });
});

describe('launch routes: the default provider D the panel reads (stage 18 F-377)', () => {
  it('D is the first registry adapter with a CLI login, the same one a new task pins; no login anywhere is null', () => {
    expect(defaultAdapterOf(adapters, routes)).toBe('claude');
    // Нет входа Claude: D — первый следующий вход, и набор новой задачи называет его же.
    const qwenOnly = createRouteRegistry([createCliLoginRoute({ id: 'qwen' })]);
    expect(defaultAdapterOf(adapters, qwenOnly)).toBe('qwen');
    expect(
      launchRouteSet({ adapters, routes: qwenOnly, delegation: delegationSchema.parse({}) })
        .defaultAdapter,
    ).toBe('qwen');
    expect(defaultAdapterOf(adapters, createRouteRegistry([]))).toBeNull();
    expect(defaultAdapterOf(adapters, undefined)).toBeNull();
  });
});
