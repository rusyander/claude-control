export { MUTATE_USAGE, runMutateCommand } from './cli.ts';
export {
  addedLines,
  addedLinesOfNewFile,
  MAX_DIFF_MUTANTS,
  planFromAdded,
  VITEST_SPEC,
  WHOLE_SPEC,
  type AddedLine,
  type DiffPlan,
} from './derive.ts';
export { parsePlan } from './plan.ts';
export { isTimeUpResult, runPlan } from './run.ts';
export { judgeDiffMutants, noneApplied, type DiffMutantsVerdict } from './survivors.ts';
export {
  findVitestEntry,
  notRunFlag,
  packageOf,
  timeUpOutcome,
  vitestRunner,
} from './vitest-runner.ts';
export { MutateRefusal } from './mutate.types.ts';
export type { MutantResult, RunPlanOptions, TestRunner, TestRunOutcome } from './mutate.types.ts';
