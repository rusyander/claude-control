import { describe, expect, it } from 'vitest';
import type { TaskFoldState } from '../../journal/reduce/reduce.types.ts';
import type { ContourPolicy } from '../../policy/resolve/resolve.types.ts';
import { decideTier } from '../../economy/tier.ts';
import { contourVerdict, judgedSetOf } from './judged-set.ts';

/**
 * Набор, который судит `tier` (F-336/F-337): контур «required» сводит две тройки одного CLI к
 * одной тройке шлюза, роли складываются — а чтобы чужая тройка без ролей не стала «всеми ролями»,
 * контур должен знать провайдера по умолчанию D задачи, как знает его запуск.
 */

const QWEN_LOGIN = {
  adapter: 'qwen',
  route: { kind: 'cli-login' as const, id: 'cli-login:qwen' },
  modelPattern: '*',
};
const QWEN_DELEGATE = {
  adapter: 'qwen',
  route: { kind: 'local' as const, id: 'local:own' },
  modelPattern: '*',
  roles: ['mechanical' as const],
};
const CLAUDE = {
  adapter: 'claude',
  route: { kind: 'cli-login' as const, id: 'cli-login:claude' },
  modelPattern: '*',
};
const REQUIRED = { mode: 'required', gateway: 'up', contourId: 'c1' } as unknown as ContourPolicy;

function state(d: string | undefined, overrides: unknown[] = []): TaskFoldState {
  return {
    taskId: 't1',
    overrides,
    created: {
      ...(d ? { defaultAdapter: d } : {}),
      allowedRoutes: [CLAUDE, QWEN_LOGIN, QWEN_DELEGATE],
      repos: [],
    },
  } as unknown as TaskFoldState;
}

describe('judgedSetOf: contour narrowing knows the default provider (F-336, F-337)', () => {
  it('F-336 two triples of a foreign CLI collapsing onto one gateway triple keep both roles: cross-review of the bare one and the delegate role', () => {
    const { contoured } = judgedSetOf(state('claude'), { contour: REQUIRED });
    expect(contoured.ok).toBe(true);
    if (!contoured.ok) return;
    const qwen = contoured.set.filter((r) => r.adapter === 'qwen');
    expect(qwen).toHaveLength(1);
    expect([...(qwen[0]!.roles ?? [])].sort()).toEqual(['cross-review', 'mechanical']);
  });

  it('a task before stage 18 (no default provider) keeps the old reading: a bare triple is every role', () => {
    const { contoured } = judgedSetOf(state(undefined), { contour: REQUIRED });
    expect(contoured.ok).toBe(true);
    if (!contoured.ok) return;
    expect(contoured.set.find((r) => r.adapter === 'qwen')!.roles).toBeUndefined();
  });
});

/**
 * F-35: под обязательным контуром набор свёртывается по D того, кто судит: правка «провайдер по
 * умолчанию» уровня единицы или шага меняет D этого шага, и набор должен свёртываться по нему же,
 * иначе роли сведённых троек не совпадут с ролями, по которым судит `tier`.
 */
describe('judgedSetOf: the set folds by the D of whoever judges (F-35)', () => {
  const QWEN_D = (scope: 'task' | 'unit' | 'step', scopeId: string) => [
    {
      seq: 1,
      scope,
      scopeId,
      timing: 'now' as const,
      field: 'defaultAdapter' as const,
      value: 'qwen',
    },
  ];
  const IDS = { taskId: 't1', unitId: 'u1', stepId: 's1' };
  const judge = (overrides: ReturnType<typeof QWEN_D>, contour: ContourPolicy | undefined) => {
    const { base, contoured } = judgedSetOf(
      state('claude', overrides),
      contour ? { contour } : {},
      {
        overrides,
        ids: IDS,
      },
    );
    const tier = decideTier(
      {
        ...IDS,
        stepModel: { tier: 'ceiling' },
        ceiling: null,
        overrides,
        stepKind: 'work',
        ...base,
      },
      'override-trial',
    );
    contourVerdict(tier, contoured);
    return tier;
  };

  it.each([
    ['no contour, unit D=qwen', QWEN_D('unit', 'u1'), undefined],
    ['contour, unit D=qwen', QWEN_D('unit', 'u1'), REQUIRED],
    ['contour, step D=qwen', QWEN_D('step', 's1'), REQUIRED],
    ['contour, task D=qwen', QWEN_D('task', 't1'), REQUIRED],
  ])('%s: the step judge goes to qwen', (_name, overrides, contour) => {
    const tier = judge(overrides, contour);
    expect(tier.ok).toBe(true);
    expect(tier.ok && tier.adapter).toBe('qwen');
  });

  it('a D set on another unit does not touch this step: the set folds by the task D', () => {
    const tier = judge(QWEN_D('unit', 'other'), REQUIRED);
    expect(tier.ok).toBe(true);
    expect(tier.ok && tier.adapter).toBe('claude');
  });

  it('without the third argument the set folds by the task D of the fold (callers that probe at task level)', () => {
    const s = state('claude', QWEN_D('task', 't1'));
    const { contoured } = judgedSetOf(s, { contour: REQUIRED });
    expect(contoured.ok).toBe(true);
    if (!contoured.ok) return;
    expect(contoured.set.find((r) => r.adapter === 'qwen')!.roles).toBeUndefined();
  });
});
