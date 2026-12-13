import { ROUTE_GRANT_ROLES } from '@agentdeck/contracts/core/journal';
import { describe, expect, it } from 'vitest';
import { rolesOf } from '../../economy/route-grants.ts';
import { routesPrecedence } from './precedence.ts';
import { resolveAllowedRoutes, rolesAt } from './resolve.ts';
import type { AllowedRoute, RouteNarrowing } from './resolve.types.ts';

/**
 * Роли тройки набора в разрешении маршрутов (этап 18, F-330..F-335): те же роли, что выводит суд
 * `tier` (`rolesOf`), и сужение слоями уровней 3 и 5, а не только 4. Тест живёт здесь, потому что
 * часть `policy` не зовёт `economy` в коде, а равенство двух выводов держать надо.
 */

const route = (adapter: string, modelPattern = '*', roles?: string[]): AllowedRoute =>
  ({
    adapter,
    route: { kind: 'cli-login', id: `cli-login-${adapter}` },
    modelPattern,
    ...(roles ? { roles } : {}),
  }) as AllowedRoute;

describe('rolesAt equals the tier court rolesOf (F-331, F-332)', () => {
  const entries: AllowedRoute[] = [
    route('claude'),
    route('codex'),
    route('claude', '*', ['mechanical']),
    route('codex', '*', ['cross-review', 'implement']),
    route('codex', '*', []),
    route('codex', '*', [...ROUTE_GRANT_ROLES]),
  ];

  it.each([undefined, 'claude', 'codex', 'gemini'])('default provider %s', (d) => {
    for (const entry of entries) {
      const court = rolesOf(entry, d);
      expect(rolesAt(entry, d)).toEqual(court === 'all' ? null : court);
    }
  });
});

describe('route roles by layer (F-330, F-333, F-334, F-335)', () => {
  const CLAUDE = route('claude');
  const resolve = (
    layer: Partial<RouteNarrowing> & { level: 3 | 4 | 5 },
    over: { d?: string; grants?: AllowedRoute[] } = {},
  ) =>
    resolveAllowedRoutes({
      launch: [CLAUDE],
      ...('d' in over
        ? over.d === undefined
          ? {}
          : { defaultAdapter: over.d }
        : { defaultAdapter: 'claude' }),
      grants: over.grants ?? [route('codex', '*', ['implement', 'cross-review'])],
      cliLoginOf: () => undefined,
      narrowings: [{ source: `r${layer.level}`, ...layer } as RouteNarrowing],
    });
  const codexRoles = (r: ReturnType<typeof resolve>) =>
    r.kind === 'set' ? r.allowedRoutes.find((x) => x.adapter === 'codex')?.roles : 'refused';

  it.each([3, 4, 5] as const)(
    'level %s narrows roles and names it; a role beyond is rejected',
    (level) => {
      const narrowed = resolve({ level, routes: [CLAUDE, route('codex', '*', ['cross-review'])] });
      expect(codexRoles(narrowed)).toEqual(['cross-review']);
      expect(routesPrecedence(narrowed).applied).toContainEqual(
        expect.objectContaining({ level, note: `r${level}: roles narrowed to cross-review` }),
      );
      const wider = resolve({ level, routes: [CLAUDE, route('codex', '*', ['mechanical'])] });
      expect(codexRoles(wider)).toEqual(['implement', 'cross-review']);
      expect(routesPrecedence(wider).rejected).toContainEqual(
        expect.objectContaining({
          level,
          why: `r${level}: adds role mechanical beyond implement, cross-review (only level 2 widens)`,
        }),
      );
    },
  );

  it('a layer naming roles [] on another CLI takes the route out of the set, not into it with no roles', () => {
    const r = resolve({ level: 4, routes: [CLAUDE, route('codex', '*', [])] });
    expect(r.kind).toBe('set');
    expect(r.kind === 'set' && r.allowedRoutes.map((x) => x.adapter)).toEqual(['claude']);
    expect(routesPrecedence(r).applied).toContainEqual(
      expect.objectContaining({ level: 4, note: 'r4: roles narrowed to none' }),
    );
  });

  it('without a default provider the refusal does not talk about one that the task lacks', () => {
    const r = resolve(
      { level: 4, routes: [{ ...CLAUDE, roles: ['mechanical'] } as AllowedRoute] },
      { d: undefined, grants: [] },
    );
    const why = routesPrecedence(r)
      .rejected.map((e) => e.why)
      .join(' ');
    expect(why).toContain('names no default provider');
    expect(why).not.toContain("default provider's routes");
  });

  it('a wish for the whole route that the set meets only on a narrower triple: the part that did not fit is named once', () => {
    const r = resolveAllowedRoutes({
      launch: [CLAUDE],
      defaultAdapter: 'claude',
      grants: [route('codex', '*', ['cross-review']), route('codex', 'gpt-6*', ['implement'])],
      cliLoginOf: () => undefined,
      narrowings: [
        { level: 4, source: 'r4', routes: [CLAUDE, route('codex', '*', ['implement'])] },
      ],
    });
    const rolesOfPattern = (pattern: string) =>
      r.kind === 'set'
        ? r.allowedRoutes.find((x) => x.adapter === 'codex' && x.modelPattern === pattern)?.roles
        : 'refused';
    expect(rolesOfPattern('*')).toEqual(['cross-review']);
    expect(rolesOfPattern('gpt-6*')).toEqual(['implement']);
    const rejected = routesPrecedence(r).rejected.filter((e) => String(e.value).endsWith('.roles'));
    expect(rejected).toHaveLength(1);
    expect(rejected[0]!.why).toBe(
      'r4: adds role implement beyond cross-review (only level 2 widens)',
    );
  });
});
