import type { DialectId, StepFn, StubModel } from '../index.d.mts';

export declare const FUSION_JUDGE_DIALECT: DialectId;

/** Диалекты планировщиков: OpenAI chat, OpenAI responses, Google generateContent. */
export declare const FUSION_PLANNER_DIALECTS: readonly DialectId[];

export declare const FUSION_STEP_MARK: RegExp;

export declare const FUSION_NO_CALL: string;

/** Вызов инструмента в ходе модели: имя и аргументы (`write_file` — `{ path, content }`). */
export interface FusionTool {
  name: string;
  args?: Record<string, unknown>;
}

/** Ход: вызовы инструментов, затем тело `step_done` в том же ответе. */
export interface FusionToolsAct {
  tools: FusionTool[];
  done: Record<string, unknown>;
}

/** Тело `step_done` (без `stepId`), ход с инструментами, поток встаёт или 500 модели. */
export type FusionAct = Record<string, unknown> | FusionToolsAct | 'stall' | 'error';

export function fusionWithTools(tools: FusionTool[], done: Record<string, unknown>): FusionToolsAct;

/** `model → (stepKey | '*') → ответ`. */
export type FusionPlan = Record<string, Record<string, FusionAct>>;

export type FusionUsage = Record<string, { input: number; output: number }>;

export function fusionStepMark(key: string): string;

export function fusionStep(plan?: FusionPlan, usage?: FusionUsage): StepFn;

export function fusionCallOf(text: unknown): Record<string, unknown> | null;

export interface FusionStub {
  stub: StubModel;
  url: string;
  close(): Promise<void>;
}

export function startFusionStub(options?: {
  port?: number;
  trace?: string;
  models?: string[];
  plan?: FusionPlan;
  usage?: FusionUsage;
}): Promise<FusionStub>;
