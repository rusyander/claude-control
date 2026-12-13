/**
 * Руки сравнения выбора модели (план эталона, N2): каждая единица прогона относится к руке своего
 * автора — понижен он судом ступени, оставлен на потолке или поднят. По рукам сравниваются первый
 * проход, тяжёлые замечания ревью и цена с весом модели; эталон допускает понижение, только если
 * рука `lowered` не хуже `ceiling`.
 */

/** Рука единицы: `applied` суда первого авторского шага; `unknown` — суда нет (старый журнал). */
export type ArmName = 'lowered' | 'ceiling' | 'raised' | 'unknown';

export interface ArmRow {
  arm: ArmName;
  /** Единиц этой руки. */
  units: number;
  /** Авторские шаги первого круга (не ревью, без пропущенных) и сколько из них кончились `done`. */
  firstPassTotal: number;
  firstPassDone: number;
  /** Замечания шагов ревью единиц руки по тяжести (`step.claimed` `findings`). */
  reviewBlocking: number;
  reviewMajor: number;
  /** Цена ходов единиц руки без веса модели и с весом (`numbers.ts` `relCost` / `relCostW`). */
  relCost: number;
  relCostW: number;
  /** Модели, поданные авторам руки (`session.started.modelServed`, иначе просьба), по алфавиту. */
  models: string[];
}
