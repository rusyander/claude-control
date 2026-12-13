import type { StepDef } from '@agentdeck/contracts/core/scenario';
import { describe, expect, it, vi } from 'vitest';
import { initialState } from '../../journal/reduce/reduce.ts';
import type { TaskFoldState } from '../../journal/reduce/reduce.types.ts';
import { delegationFactsOf } from './delegation-facts.ts';
import { riskFactsOf } from './risk-facts.ts';

/**
 * Реестр проверок греется на шаге без единицы (F-218): риск куска судится по тому же реестру, что
 * и делегат, и первый кусок холодного процесса не идёт с `coverage unknown`, когда делегирование
 * выключено. Один порт на обоих судей (F-217, F-219): оба читают реестр через `registryOf`.
 */

const state = {
  ...initialState('0190a000-0000-7000-8000-0000000000ff'),
  created: {
    defaultAdapter: 'claude',
    repos: [{ repoKey: 'r1', path: '/repo/r1' }],
  },
} as unknown as TaskFoldState;

const PLAN = { stepId: null, unitId: null, def: { id: 'plan', kind: 'plan' } as StepDef };

describe('stage 18 registry warm-up on a step without a unit', () => {
  it('F-218: the tier risk facts warm the registry of every task repository, delegation off', () => {
    const port = vi.fn(() => ({ unknown: 'not read yet' }));
    expect(riskFactsOf(state, [], PLAN, { checkRegistry: port })).toBeNull();
    expect(port).toHaveBeenCalledWith({ repoKey: 'r1', path: '/repo/r1' });
  });

  it('delegation facts warm only where delegation is enabled: off — the port is not read', () => {
    const port = vi.fn(() => ({ unknown: 'not read yet' }));
    expect(delegationFactsOf(state, [], PLAN, { checkRegistry: port })).toBeNull();
    expect(port).not.toHaveBeenCalled();
    const on = {
      leadSection: () => ({ defaults: { delegation: { enabled: true, allow: [] } } }) as never,
      checkRegistry: port,
    };
    delegationFactsOf(state, [], PLAN, on);
    expect(port).toHaveBeenCalledWith({ repoKey: 'r1', path: '/repo/r1' });
  });
});
