/**
 * Требования (02 §Requirements, зона C этапа 4): судья `decideRequirements` (P01), суд записи
 * `evidenceProblem` (P92), извлечение с id ядра (G3 G4), входы судьи из журнала и факты после шага.
 */
export type * from './requirements.types.ts';
export { decideRequirements, extractionReviewed, FROM_SOURCE } from './decide.ts';
export { detectMoves } from './moves-detect.ts';
export { moveReason, movedTo, movesOf, type Move, type MovedTo, type Moves } from './moves.ts';
export { evidenceProblem } from './evidence.ts';
export {
  applyExtraction,
  extractedBefore,
  extractionPlan,
  type ExtractionPlan,
} from './extraction.ts';
export { citedEvidence, requirementsInputOf, type JudgedInput } from './journal-view.ts';
export { postStepFacts, type PostStepDeps, type PostStepFacts } from './facts.ts';
export {
  holdersOf,
  integrationOnly,
  openInScope,
  openInScopeRows,
  passedOnTo,
  passesOn,
  unitRequirementScope,
  withinScope,
  type OpenRow,
  type PassedOn,
} from './unit-scope.ts';
export { openAfterPublish, openRequirementRows, publishedSplitUnits } from './after-publish.ts';
