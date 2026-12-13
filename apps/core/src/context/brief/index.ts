/** Бриф шага (03 §Context): части, бюджеты (сверх — отказ сборки), маска выхода, секции брифа. */
export {
  FUSION_CANDIDATE_BYTES,
  FUSION_LINE_BYTES,
  FUSION_LISTED,
  fusionPart,
  type FusionBriefRef,
  type FusionBriefUnit,
} from './fusion.ts';
export {
  BIN_BUDGET,
  binOf,
  BriefOverBudget,
  buildBrief,
  enforceBudget,
  KIND_TOTAL,
  orderParts,
  renderPart,
} from './brief.ts';
export {
  findingsPart,
  handoffPart,
  platformRulesPart,
  PREVIOUS_ATTEMPT_BYTES,
  previousAttemptPart,
  RECON_BRIEF_BYTES,
  RECON_FILES_LISTED,
  reconMapPart,
} from './sections.ts';
export { requirementHead, requirementsText } from './rows.ts';
export {
  PLAN_HANDOFF_BYTES,
  PLAN_LINE_BYTES,
  PLAN_LISTED,
  PLAN_PART_BYTES,
  planHandoffPart,
} from './plan-handoff.ts';
export {
  BRIEF_SECTION_IDS,
  type Brief,
  type BriefPart,
  type BriefPartId,
  type BriefPlaced,
  type BudgetBin,
  type BudgetBreach,
  type RenderedPart,
  type SentSection,
} from './brief.types.ts';
export type {
  DoneStepRef,
  FindingRef,
  HandoffInput,
  NotebookRef,
  PlanHandoffRef,
  PreviousAttemptRef,
} from './sections.types.ts';
