import type { FusionLabel } from '@agentdeck/contracts/core/fusion';
import type { StepDoneCall } from '@agentdeck/contracts/core/model-tools';
import type { AllowedRoute } from '../../policy/resolve/resolve.types.ts';
import type { SessionRecord } from '../../journal/reduce/reduce.types.ts';

/** Куски плана, как их несёт `step_done`. */
export type FusionUnits = NonNullable<StepDoneCall['units']>;

/** Планировщик слота: тройка набора задачи с ролью `plan`, слот с единицы, метка `C<слот>`. */
export interface FusionPlanner {
  slot: number;
  label: FusionLabel;
  route: AllowedRoute;
}

/** Кандидат, сдавший план: метка, попытка, на чём шла его сессия, куски и их отпечаток. */
export interface FusionProposed {
  label: FusionLabel;
  slot: number;
  stepId: string;
  adapter: string;
  route: SessionRecord['route'];
  model: string | null;
  /** sha256 канонического JSON кусков (hex). */
  planHash: string;
  units: FusionUnits;
}

/** Кандидат без плана: провал, пропуск или конец без кусков. */
export interface FusionFailed {
  label: FusionLabel;
  slot: number;
  stepId: string | null;
  reason: string;
}

/** Что судья видит: сданные планы, неудачи и слоты, которые ещё идут или не начинались. */
export interface FusionCandidates {
  proposed: FusionProposed[];
  failed: FusionFailed[];
  /** Слоты без конечной попытки (идёт или не начат). */
  pending: number[];
}
