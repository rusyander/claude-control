import type {
  CheckEntry,
  CompositionUnit,
  RecordGrade,
  Unmet,
} from '@agentdeck/contracts/core/records';
import { covers } from '../key/index.ts';

/** Общие кирпичи судьи итога и суда части деления (`compose.ts`, `part.ts`). */

export const WHOLE_REPO = '.';

export interface Pair {
  entry: CheckEntry;
  unit: string;
}

export interface Judged {
  unit?: CompositionUnit;
  run?: {
    checkId: string;
    unit: string;
    grade: RecordGrade;
    retry?: { of: string; tests: string[]; tree?: 'base' };
  };
  unmet?: Unmet;
  stale?: boolean;
  flaky?: boolean;
}

export const ref = (checkId: string, unit: string): string => `${checkId}:${unit}`;

export function touches(prefixes: readonly string[], changed: readonly string[]): boolean {
  return prefixes.some((p) => changed.some((c) => covers(p, c)));
}
