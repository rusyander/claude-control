import { describe, expect, it } from 'vitest';
import type { TaskFoldState } from '../../journal/reduce/reduce.types.ts';
import type { ContourPolicy } from '../../policy/resolve/resolve.types.ts';
import { presetStep } from './presets.ts';
import { decideRouting } from './route-step.ts';

/**
 * F-35: суд шага под обязательным контуром сворачивает набор по D своего шага. «Провайдер по
 * умолчанию» qwen, заданный на единице или шаге, ведёт шаг работы на qwen; правка другой единицы
 * шага не касается.
 */

const CLAUDE = {
  adapter: 'claude',
  route: { kind: 'cli-login' as const, id: 'cli-login:claude' },
  modelPattern: '*',
};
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
const REQUIRED = { mode: 'required', gateway: 'up', contourId: 'c1' } as unknown as ContourPolicy;
const WORK = presetStep('work', 'work', 'Работа', []);

const state = (overrides: unknown[]): TaskFoldState =>
  ({
    taskId: 't1',
    overrides,
    created: {
      defaultAdapter: 'claude',
      allowedRoutes: [CLAUDE, QWEN_LOGIN, QWEN_DELEGATE],
      repos: [],
    },
    units: {},
    steps: {},
    sessions: {},
  }) as unknown as TaskFoldState;

const qwenD = (scope: 'task' | 'unit' | 'step', scopeId: string) => ({
  seq: 1,
  scope,
  scopeId,
  timing: 'now',
  field: 'defaultAdapter',
  value: 'qwen',
});

describe('decideRouting: the contour set folds by the D of the step (F-35)', () => {
  const route = (overrides: unknown[], unitId = 'u1') =>
    decideRouting(state(overrides), { stepId: 's1', unitId, def: WORK }, { contour: REQUIRED })
      .tier;

  it.each([
    ['unit', qwenD('unit', 'u1')],
    ['step', qwenD('step', 's1')],
    ['task', qwenD('task', 't1')],
  ])('D=qwen on the %s level: the work step goes to qwen, not to no-route', (_level, row) => {
    const tier = route([row]);
    expect(tier.ok).toBe(true);
    expect(tier.ok && tier.adapter).toBe('qwen');
  });

  it('D=qwen on another unit leaves this step on the task D', () => {
    const tier = route([qwenD('unit', 'other')]);
    expect(tier.ok && tier.adapter).toBe('claude');
  });
});
