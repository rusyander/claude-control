import type { Scenario } from '@agentdeck/contracts/core/scenario';
import { MINI_SCENARIO } from '../../../../journal/__fixtures__/journal-harness.ts';
import type { PlanStep } from './interventions.types.ts';

/**
 * Сценарий библиотеки вмешательств: шаги `work` по цепочке (каждый после предыдущего). Форма
 * шага — `MINI_SCENARIO` (каждое поле названо, P42); версия 2 правки — та же цепочка плюс шаг.
 */

export const SCENARIO_ID = 'proof-int';

const STEP = MINI_SCENARIO.steps[0]!;

export function chainScenario(version: number, ids: readonly string[]): Scenario {
  return {
    id: SCENARIO_ID,
    version,
    title: `proof interventions v${version}`,
    steps: ids.map((id, i) => ({
      ...STEP,
      id,
      title: `step ${id}`,
      after: i === 0 ? [] : [ids[i - 1]!],
    })),
  };
}

/** Шаг модели: свой файл и свой коммит (по ним видно, какой шаг дошёл до копии). */
export function planStep(id: string, over: Partial<PlanStep> = {}): PlanStep {
  return {
    file: `proof/${id}.txt`,
    content: `proof step ${id}\n`,
    message: `proof: step ${id}`,
    ...over,
  };
}
