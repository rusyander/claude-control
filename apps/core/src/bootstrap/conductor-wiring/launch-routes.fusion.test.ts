import { delegationSchema } from '@agentdeck/contracts/core/lead';
import { fusionSchema } from '@agentdeck/contracts/core/fusion';
import { describe, expect, it } from 'vitest';
import { createAdapterRegistry } from '../../adapters/index.ts';
import { createCliLoginRoute } from '../../routes/cli-login/cli-login.ts';
import { createRouteRegistry } from '../../routes/registry.ts';
import { plannersOfSet } from '../../conductor/fusion/pool.ts';
import { launchRouteResolution, launchRouteSet } from './launch-routes.ts';

/**
 * Планировщики слияния в наборе запуска (этап 18, P229a): включённое слияние кладёт каждому
 * планировщику тройку с ролью `plan` (маршрут по умолчанию — вход его CLI, шаблон — модель или `*`);
 * выключенное не кладёт ничего; вход самого D и маршрут вне реестра пропущены; роль `plan`
 * складывается с ролями делегирования на той же тройке, а не теряется.
 */

const routes = createRouteRegistry([
  createCliLoginRoute({ id: 'claude' }),
  createCliLoginRoute({ id: 'qwen' }),
  createCliLoginRoute({ id: 'codex' }),
]);
const adapters = createAdapterRegistry();
const OFF = delegationSchema.parse({});

const setOf = (fusion: unknown, delegation = OFF) =>
  launchRouteSet({ adapters, routes, delegation, fusion: fusionSchema.parse(fusion) });

describe('stage 18 P229a launch routes: fusion planners', () => {
  it('off: no triple carries the plan role', () => {
    const set = setOf({ enabled: false, planners: [{ adapter: 'qwen' }] });
    expect(set.routes.some((r) => r.roles?.includes('plan'))).toBe(false);
    expect(setOf({}).routes).toEqual(launchRouteSet({ adapters, routes, delegation: OFF }).routes);
  });

  it('on: each planner on its login with plan, its model as the pattern; D login and unknown routes skipped', () => {
    const set = setOf({
      enabled: true,
      planners: [
        { adapter: 'qwen' },
        { adapter: 'codex', model: 'gpt-codex' },
        { adapter: 'claude' },
      ],
    });
    // Маршрута входа gemini в реестре нет: планировщик пропущен, тройки `plan` нет.
    const unknown = setOf({ enabled: true, planners: [{ adapter: 'gemini' }] });
    expect(unknown.routes.some((r) => r.roles?.includes('plan'))).toBe(false);
    expect(set.defaultAdapter).toBe('claude');
    const plan = set.routes.filter((r) => r.roles?.includes('plan'));
    expect(plan).toEqual([
      {
        adapter: 'qwen',
        route: { kind: 'cli-login', id: 'cli-login:qwen' },
        modelPattern: '*',
        roles: ['cross-review', 'plan'],
      },
      {
        adapter: 'codex',
        route: { kind: 'cli-login', id: 'cli-login:codex' },
        modelPattern: 'gpt-codex',
        roles: ['plan'],
      },
    ]);
  });

  it('a planner equal to D is no grant at all: the resolution names no level 2 grant for the D triple', () => {
    // План D — судья слияния: вход самого D кандидатом не бывает. Вход D несёт все роли, и решатель
    // молча принял бы роль `plan` на нём как «уже есть» — набор тот же; различие только в строках
    // решения (`applied`), их и сверяем с выключенным слиянием.
    const resolve = (enabled: boolean) =>
      launchRouteResolution({
        adapters,
        routes,
        delegation: OFF,
        fusion: fusionSchema.parse({ enabled, planners: [{ adapter: 'claude' }] }),
      });
    const on = resolve(true);
    const off = resolve(false);
    expect(on?.kind).toBe('set');
    expect(on?.applied.map((a) => `${a.path} — ${a.reason}`)).toEqual(
      off?.applied.map((a) => `${a.path} — ${a.reason}`),
    );
    expect(on?.applied.some((a) => a.reason.includes('already held'))).toBe(false);
  });

  it('F-204: a planner equal to D with a model template is dropped as well', () => {
    const set = setOf({ enabled: true, planners: [{ adapter: 'claude', model: 'sonnet' }] });
    expect(set.routes.some((r) => r.roles?.includes('plan'))).toBe(false);
  });

  it('F-221: D is the first registry login — with no Claude login a planner on that D is dropped, the others stay', () => {
    // Реестр без входа Claude: D — первый вход реестра (F-377), то есть Qwen; его вход планировщиком не бывает.
    const noClaude = createRouteRegistry([
      createCliLoginRoute({ id: 'qwen' }),
      createCliLoginRoute({ id: 'codex' }),
    ]);
    const got = launchRouteSet({
      adapters,
      routes: noClaude,
      delegation: OFF,
      fusion: fusionSchema.parse({
        enabled: true,
        planners: [{ adapter: 'qwen' }, { adapter: 'codex' }],
      }),
    });
    expect(got.defaultAdapter).toBe('qwen');
    expect(got.routes.filter((r) => r.roles?.includes('plan')).map((r) => r.adapter)).toEqual([
      'codex',
    ]);
  });

  it('a planner that is also a delegate keeps both roles on one triple', () => {
    const delegation = delegationSchema.parse({
      enabled: true,
      allow: [{ adapter: 'qwen', roles: ['mechanical'] }],
    });
    const got = setOf({ enabled: true, planners: [{ adapter: 'qwen' }] }, delegation).routes.find(
      (r) => r.adapter === 'qwen',
    );
    expect(got?.roles).toEqual(['mechanical', 'cross-review', 'plan']);
  });
});

/**
 * F-36, F-37: порядок отметок планировщиков задаёт порядок слотов C1–C3. Слоты считаются по набору
 * задачи, поэтому тройка планировщика, уже стоящая в наборе (вход CLI второго ревью, разрешение
 * делегирования), встаёт в набор на место своей отметки, а не на место прежней роли.
 */
describe('F-36 F-37 launch routes: the order of ticks is the order of the slots', () => {
  const slotsOf = (fusion: unknown, delegation = OFF): string[] => {
    const set = setOf(fusion, delegation);
    return plannersOfSet(set.routes, set.defaultAdapter).map(
      (p) => `${p.label}=${p.route.adapter}`,
    );
  };

  it.each([
    [
      [{ adapter: 'qwen' }, { adapter: 'codex' }],
      ['C1=qwen', 'C2=codex'],
    ],
    [
      [{ adapter: 'codex' }, { adapter: 'qwen' }],
      ['C1=codex', 'C2=qwen'],
    ],
    [
      [{ adapter: 'codex', model: 'gpt-codex' }, { adapter: 'qwen' }],
      ['C1=codex', 'C2=qwen'],
    ],
  ])(
    'ticks %j → slots %j (the logins of qwen and codex already stand in the set)',
    (planners, want) => {
      expect(slotsOf({ enabled: true, planners })).toEqual(want);
    },
  );

  it('a planner that is also a delegate stands at its tick, not at the place of the delegation', () => {
    const delegation = delegationSchema.parse({
      enabled: true,
      allow: [{ adapter: 'qwen', roles: ['mechanical'] }],
    });
    expect(
      slotsOf({ enabled: true, planners: [{ adapter: 'codex' }, { adapter: 'qwen' }] }, delegation),
    ).toEqual(['C1=codex', 'C2=qwen']);
  });

  it('the set keeps D first and the roles on the triples the same', () => {
    const set = setOf({
      enabled: true,
      planners: [{ adapter: 'codex' }, { adapter: 'qwen' }],
    });
    expect(set.routes[0]?.adapter).toBe('claude');
    expect(set.routes.find((r) => r.adapter === 'qwen')?.roles).toEqual(['cross-review', 'plan']);
    expect(set.routes.find((r) => r.adapter === 'codex')?.roles).toEqual(['cross-review', 'plan']);
  });
});
