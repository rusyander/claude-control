import {
  isReservedStepId,
  reservedStepIdProblem,
  scenarioProblems,
  type Scenario,
} from '@agentdeck/contracts/core/scenario';

/**
 * Идентификаторы шагов, которые ядро выдаёт само: `hand-off-<n>` (дочерний шаг передачи, P228) и
 * `plan-fusion-<k>` (кандидат плана, P229a). Шаг автора с таким id молча подменял производное
 * определение или выпадал из обхода единицы («all steps satisfied» без него), поэтому сценарий с
 * ним отказан при чтении и правке, а причина названа (F-101, F-102). Правило — в контрактах
 * (`isReservedStepId`), его читает и редактор панели.
 */
export function reservedIdProblems(scenario: Pick<Scenario, 'steps'>): string[] {
  return scenario.steps
    .filter((d) => isReservedStepId(d.id))
    .map((d) => reservedStepIdProblem(d.id));
}

/** Правила платформы по контракту сценария + id, зарезервированные ядром. */
export function scenarioProblemsOf(scenario: Scenario): string[] {
  return [...scenarioProblems(scenario), ...reservedIdProblems(scenario)];
}
