import { describe, expect, it } from 'vitest';
import { resolveAllowedRoutes } from './resolve.ts';
import type { AllowedRoute, AllowedSetInput } from './resolve.types.ts';

/**
 * P199 (этап 18): разрешение уровня 2 с ролями не теряется молча. Запись делегата с закреплённой
 * моделью на входе CLI (`qwen` / `qwen-coder` / механика) рядом со входом `*` того же CLI (второе
 * ревью) — своя тройка набора: шаблон `*` её покрывает, но роли механики не держит. Пропускается
 * только запись, чьи роли покрывающая тройка уже держит, и пропуск назван. Слои 3–5 и контур эту
 * тройку и её роли не теряют.
 */

const login = (adapter: string, pattern = '*'): AllowedRoute => ({
  adapter,
  route: { kind: 'cli-login', id: `cli-login:${adapter}` },
  modelPattern: pattern,
});
const QWEN_REVIEW: AllowedRoute = { ...login('qwen'), roles: ['cross-review'] };
const QWEN_PINNED: AllowedRoute = { ...login('qwen', 'qwen-coder'), roles: ['mechanical'] };
const OWN_DELEGATE: AllowedRoute = {
  adapter: 'claude',
  route: { kind: 'local', id: 'local:own' },
  modelPattern: 'qwen-coder',
  roles: ['mechanical'],
};

const input = (over: Partial<AllowedSetInput> = {}): AllowedSetInput => ({
  launch: [login('claude')],
  defaultAdapter: 'claude',
  cliLoginOf: (adapter) => login(adapter),
  grants: [QWEN_REVIEW, QWEN_PINNED],
  narrowings: [],
  ...over,
});

const rows = (r: ReturnType<typeof resolveAllowedRoutes>): string[] =>
  r.kind === 'set'
    ? r.allowedRoutes.map(
        (x) => `${x.adapter}/${x.route.id}/${x.modelPattern}=${x.roles?.join('+') ?? 'none'}`,
      )
    : [`refused:${r.code}`];

describe('stage 18 P199: a role grant covered by a wider triple is kept or named, never lost', () => {
  it('a model-pinned grant beside the CLI login stays its own triple; the login keeps only cross-review', () => {
    const r = resolveAllowedRoutes(input());
    expect(rows(r)).toEqual([
      'claude/cli-login:claude/*=none',
      'qwen/cli-login:qwen/*=cross-review',
      'qwen/cli-login:qwen/qwen-coder=mechanical',
    ]);
    expect(r.applied).toContainEqual({
      level: 2,
      path: 'routes.qwen/cli-login:qwen/qwen-coder',
      reason: 'level 2 grant: mechanical',
    });
  });

  it('a grant whose roles the covering triple already holds is skipped, and the skip is named', () => {
    const r = resolveAllowedRoutes(
      input({ grants: [{ ...QWEN_REVIEW, roles: ['mechanical', 'cross-review'] }, QWEN_PINNED] }),
    );
    expect(rows(r)).toEqual([
      'claude/cli-login:claude/*=none',
      'qwen/cli-login:qwen/*=mechanical+cross-review',
    ]);
    expect(r.applied).toContainEqual({
      level: 2,
      path: 'routes.qwen/cli-login:qwen/qwen-coder',
      reason: 'level 2 grant already held by qwen/cli-login:qwen/*',
    });
  });

  it('a layer naming the whole login keeps the pinned triple with its role (intersection, not loss)', () => {
    const r = resolveAllowedRoutes(
      input({
        narrowings: [{ level: 4, source: 'r1: repo', routes: [login('claude'), login('qwen')] }],
      }),
    );
    expect(rows(r)).toEqual([
      'claude/cli-login:claude/*=none',
      'qwen/cli-login:qwen/*=cross-review',
      'qwen/cli-login:qwen/qwen-coder=mechanical',
    ]);
    expect(r.applied.filter((e) => e.level === 4)).toEqual([]);
  });

  it('a layer naming the pinned triple with its role keeps it; no false role rejection', () => {
    const r = resolveAllowedRoutes(
      input({
        narrowings: [
          {
            level: 4,
            source: 'r1: repo',
            routes: [login('claude'), { ...login('qwen', 'qwen-coder'), roles: ['mechanical'] }],
          },
        ],
      }),
    );
    expect(rows(r)).toEqual([
      'claude/cli-login:claude/*=none',
      'qwen/cli-login:qwen/qwen-coder=mechanical',
    ]);
    expect(r.rejected).toEqual([]);
    expect(r.applied).toContainEqual({
      level: 4,
      path: 'routes.qwen/cli-login:qwen/qwen-coder.roles',
      reason: 'r1: repo: roles narrowed to mechanical',
    });
  });

  it('a layer role beyond what the set holds for the triple is rejected once and named', () => {
    const r = resolveAllowedRoutes(
      input({
        narrowings: [
          {
            level: 4,
            source: 'r1: repo',
            routes: [login('claude'), { ...login('qwen', 'qwen-coder'), roles: ['implement'] }],
          },
        ],
      }),
    );
    expect(rows(r)).toEqual([
      'claude/cli-login:claude/*=none',
      'qwen/cli-login:qwen/qwen-coder=mechanical+cross-review',
    ]);
    expect(r.rejected).toEqual([
      {
        level: 4,
        path: 'routes.qwen/cli-login:qwen/qwen-coder.roles',
        reason:
          'r1: repo: adds role implement beyond mechanical, cross-review (only level 2 widens)',
      },
    ]);
  });

  it('a required contour carries the roles through the gateway: the delegate of D stays a delegate', () => {
    const r = resolveAllowedRoutes(
      input({
        grants: [QWEN_REVIEW, QWEN_PINNED, OWN_DELEGATE],
        contour: { contourId: 'c1', mode: 'required', gateway: 'up' },
      }),
    );
    expect(rows(r)).toEqual([
      'claude/gateway:c1/*=none',
      'qwen/gateway:c1/*=cross-review',
      'qwen/gateway:c1/qwen-coder=mechanical',
      'claude/gateway:c1/qwen-coder=mechanical',
    ]);
  });
});
