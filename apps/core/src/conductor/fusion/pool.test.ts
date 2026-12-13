import { describe, expect, it } from 'vitest';
import type { TaskFoldState } from '../../journal/reduce/reduce.types.ts';
import { fusionPlannersOf, slotsMovedByDefault } from './pool.ts';

/**
 * F-65: слоты кандидатов слияния зависят от D суда шага (вход CLI, ставший D, — судья, не
 * планировщик); `slotsMovedByDefault` называет правку D, которая их сдвинет.
 */

const login = (adapter: string, roles?: readonly string[]) => ({
  adapter,
  route: { kind: 'cli-login' as const, id: `cli-login:${adapter}` },
  modelPattern: '*',
  ...(roles ? { roles } : {}),
});

function state(): TaskFoldState {
  return {
    taskId: 't1',
    seq: 7,
    created: {
      defaultAdapter: 'claude',
      allowedRoutes: [login('claude'), login('qwen', ['plan']), login('codex', ['plan'])],
      repos: [],
      lead: { profile: 'balanced', fusion: true },
    },
    overrides: [],
  } as unknown as TaskFoldState;
}

describe('slotsMovedByDefault (F-65)', () => {
  it('the same D moves nothing; a planner login becoming D drops its slot and renumbers the rest', () => {
    const s = state();
    expect(fusionPlannersOf(s).map((p) => `${p.label}=${p.route.adapter}`)).toEqual([
      'C1=qwen',
      'C2=codex',
    ]);
    expect(slotsMovedByDefault(s, 'claude')).toBe(false);
    expect(slotsMovedByDefault(s, 'qwen')).toBe(true);
    expect(slotsMovedByDefault(s, 'codex')).toBe(true);
  });

  it('the probe leaves the fold as it was', () => {
    const s = state();
    slotsMovedByDefault(s, 'qwen');
    expect(s.overrides).toEqual([]);
  });
});
