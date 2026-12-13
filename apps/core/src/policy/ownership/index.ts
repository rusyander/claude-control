export {
  decideOwnership,
  delegatedScopeRefusal,
  namesAnyOf,
  namesOnlySiblingPaths,
  ownedBySibling,
  ownershipBrief,
  pathsNamedIn,
} from './ownership.ts';
export { cleanGlobs } from './clean-glob.ts';
export { consequenceOf, ownedNow } from './handover.ts';
export { partUnitsOf } from './part-units.ts';
export type {
  ConsequenceMate,
  ConsequenceView,
  FileOwner,
  OwnershipConsequence,
  OwnershipDecision,
  SiblingUnit,
} from './ownership.types.ts';
