import type { StepContext, StepResult } from '../index.d.mts';

export declare const SUB_MARK: 'REVIEW_LANE_TASK';
export declare const NO_REVIEW_MODE: 'NO_REVIEW_MODE';

export type ReviewLaneModel = 'sonnet' | 'opus';

/** Разобранная метка `[review-mode …]`; `null` — такого субагента в режиме нет. */
export interface ReviewTag {
  mode: 'mixed' | 'strict' | 'fast';
  lanes: ReviewLaneModel;
  twin: ReviewLaneModel | null;
  provers: ReviewLaneModel;
  green: ReviewLaneModel | null;
}

export interface ReviewLanesPlan {
  /** Число дорожек; по умолчанию 2. */
  lanes?: number;
  /** Номер дорожки утверждений, у которой близнец; по умолчанию 1. */
  twinOf?: number;
  /** Находки с важностью; по умолчанию F1 🔴 и F2 🟢. */
  findings?: { id: string; sev: '🔴' | '🟡' | '❓' | '🟢' }[];
}

/** Один субагент: описание вызова и модель (`null` — без поля `model`, Opus). */
export interface ReviewLaneSpawn {
  description: string;
  model: 'sonnet' | null;
}

export declare function parseReviewTag(text: string): ReviewTag | null;
export declare function reviewLanesSequence(
  tag: ReviewTag,
  plan?: ReviewLanesPlan,
): ReviewLaneSpawn[];
export declare function reviewLanesStep(ctx: StepContext, plan?: ReviewLanesPlan): StepResult;
