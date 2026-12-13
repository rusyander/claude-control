import type { StepDef } from '@agentdeck/contracts/core/scenario';
import { describe, expect, it, vi } from 'vitest';
import type { SplitEnv } from '../../conductor/estimate/index.ts';
import { INTEGRATION_ROLE } from '../../conductor/gates/index.ts';
import type { ConductorWiringDeps } from './conductor-wiring.types.ts';
import { splitHooksWith } from './split.ts';

/**
 * Суд владения и бриф владения — для единиц с путями. Единица интеграции путей не держит: её
 * работа — слияние правок предшественников, и суд над ней (база = последний предшественник)
 * назвал бы «чужими» файлы остальных — ложный сигнал на шаге integration-gate.
 */

const unit = (
  name: string,
  ownedPaths: string[],
  role?: string,
  splitId: string | null = 's1',
) => ({
  name,
  ownedPaths,
  role,
  after: [],
  repoKey: 'r1',
  splitId,
  state: 'running',
  branch: `agentdeck/${name}`,
});

function stand(extra: Record<string, ReturnType<typeof unit>> = {}) {
  const append = vi.fn((line: Record<string, unknown>) => ({ ...line, seq: 1 }));
  const task = {
    state: {
      task: 'running',
      units: {
        u1: unit('api', ['packages/api/**']),
        u9: unit('integration', [], INTEGRATION_ROLE),
        ...extra,
      },
      created: { repos: [{ repoKey: 'r1', path: '/nowhere', baseRef: 'main' }] },
    },
    append,
  };
  const deps = { registry: { live: () => task } } as unknown as ConductorWiringDeps;
  return { hooks: splitHooksWith(deps, {} as SplitEnv), append };
}

const ctx = (unitId: string) => ({
  taskId: 't1',
  unitId,
  repoKey: 'r1',
  copyDir: '/nowhere/copy',
  stepId: 'st1',
  def: { id: 'integration-gate', kind: 'gate' } as unknown as StepDef,
  round: 1,
  sessionId: null,
});

describe('split hooks: ownership skips the integration unit', () => {
  it('a path-owning unit gets the ownership brief at unit start', async () => {
    const { hooks } = stand();
    const start = await hooks.onUnitStart!(ctx('u1'));
    expect(JSON.stringify(start.sections)).toContain('Owned paths of this unit: packages/api/**.');
  });

  it('a unit 0 that owns named paths (XL child) gets the ownership brief and the court', async () => {
    // Часть XL — единица 0 дочерней задачи: `splitId` пуст, но пути названы — суд и бриф как у единицы деления.
    const { hooks } = stand({ u0: unit('estimate', ['src/a.ts'], undefined, null) });
    const start = await hooks.onUnitStart!(ctx('u0'));
    expect(JSON.stringify(start.sections)).toContain('Owned paths of this unit: src/a.ts.');
  });

  it('the integration unit: no brief, no ownership judge, nothing journaled', async () => {
    const { hooks, append } = stand();
    expect((await hooks.onUnitStart!(ctx('u9'))).sections).toEqual([]);
    expect((await hooks.preStep!(ctx('u9'))).sections).toEqual([]);
    const post = await hooks.postStep!(ctx('u9'), { kind: 'step_done' } as never);
    expect(post).toEqual({ verdict: { ok: true }, facts: {} });
    expect(append).not.toHaveBeenCalled();
  });
});
