import type { GuardConfig } from './backend-guard-script.mjs';

export declare const GUARD_RULES_DIR: string;
export declare const GUARD_RULES_VERSION: number;

export interface GuardRulesRecord {
  version: number;
  repo: string;
  rules: GuardConfig;
  at: string;
}

export declare function guardRulesKey(realPath: string, os?: string): string;
export declare function guardRulesFile(coreHome: string, realPath: string, os?: string): string;
export declare function guardRulesRecord(
  realPath: string,
  rules: GuardConfig,
  os?: string,
  at?: Date,
): GuardRulesRecord;
export declare function parseGuardRules(text: string): GuardConfig | null;
