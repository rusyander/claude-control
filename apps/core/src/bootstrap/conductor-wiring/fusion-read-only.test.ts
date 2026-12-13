import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { StepDef } from '@agentdeck/contracts/core/scenario';
import { describe, expect, it, vi } from 'vitest';
import type { ConductorWiringDeps } from './conductor-wiring.types.ts';
import { FUSION_UNJUDGED_CODE, fusionReadOnlyHooks } from './fusion-read-only.ts';
import { ZONE_ORDER } from './index.ts';
import { scenarioHooks } from './scenario.ts';
import { splitHooks } from './split.ts';

/**
 * Суд «план-кандидат только читает» — место в цепочке и края без git. Настоящий откат правки
 * кандидата на копии проверяет стенд слияния (`run.fusion.test.ts`, S7).
 */

const ctx = (defId: string, copyDir: string | null = '/nowhere/copy', kind = 'plan') => ({
  taskId: 't1',
  unitId: 'u0',
  repoKey: 'r1',
  copyDir,
  stepId: `st-${defId}`,
  def: { id: defId, kind } as unknown as StepDef,
  round: 1,
  sessionId: null,
});

describe('fusion read-only judge', () => {
  it('sits after the scenario zone and before the split zone (first refusal decides)', () => {
    const at = ZONE_ORDER.indexOf(fusionReadOnlyHooks);
    expect(at).toBeGreaterThan(ZONE_ORDER.indexOf(scenarioHooks));
    expect(at).toBeLessThan(ZONE_ORDER.indexOf(splitHooks));
  });

  it('a step that is neither a candidate nor a plan, and a candidate without a copy, pass without reading the task', async () => {
    const live = vi.fn();
    const hooks = fusionReadOnlyHooks({ registry: { live } } as unknown as ConductorWiringDeps);
    for (const s of [ctx('work', '/nowhere/copy', 'work'), ctx('plan-fusion-1', null)]) {
      expect(await hooks.preStep!(s)).toEqual({ verdict: { ok: true }, sections: [] });
      expect(await hooks.postStep!(s, { kind: 'step_done' } as never)).toEqual({
        verdict: { ok: true },
        facts: {},
      });
    }
    expect(live).not.toHaveBeenCalled();
  });

  it('the plan step of a task without fusion passes without reading the journal', async () => {
    const task = { taskId: 't1', dir: '/nowhere/journal', state: { created: { lead: {} } } };
    const hooks = fusionReadOnlyHooks({
      registry: { live: () => task },
    } as unknown as ConductorWiringDeps);
    expect(await hooks.preStep!(ctx('plan'))).toEqual({ verdict: { ok: true }, sections: [] });
  });

  it('a candidate with no snapshot record and an unknown unit base is refused unjudged, not passed', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'core-fusion-ro-'));
    const task = { taskId: 't1', dir, state: { units: {}, created: { repos: [] } } };
    const hooks = fusionReadOnlyHooks({
      registry: { live: () => task },
    } as unknown as ConductorWiringDeps);
    const post = await hooks.postStep!(ctx('plan-fusion-2'), { kind: 'step_done' } as never);
    expect(post.verdict).toMatchObject({ ok: false, stop: 'step', code: FUSION_UNJUDGED_CODE });
    expect(post.verdict.ok === false && post.verdict.reason).toContain(
      'candidate copy not judged read-only: unit u0 is not in the live task',
    );
  });
});
