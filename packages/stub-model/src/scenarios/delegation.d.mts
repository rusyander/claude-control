import type { DialectId, StepFn, StubModel } from '../index.d.mts';

/** Диалекты делегатов: все четыре протокола заглушки, порядок — как у `DIALECT_IDS`. */
export declare const DELEGATION_DIALECTS: readonly DialectId[];

/** Что модель делает на шаге: ответ с расходом, поток встаёт, 503 «слот занят». */
export type DelegationAct = 'pass' | 'stall' | 'busy';

/** `model → (stepKey | '*') → действие`. */
export type DelegationPlan = Record<string, Record<string, DelegationAct>>;

export type DelegationUsage = Record<string, { input: number; output: number }>;

export declare const STEP_MARK: RegExp;

export function stepMark(key: string): string;

export function delegationStep(plan?: DelegationPlan, usage?: DelegationUsage): StepFn;

export interface DelegationStub {
  stub: StubModel;
  url: string;
  close(): Promise<void>;
}

export function startDelegationStub(options?: {
  port?: number;
  trace?: string;
  models?: string[];
  plan?: DelegationPlan;
  usage?: DelegationUsage;
}): Promise<DelegationStub>;
