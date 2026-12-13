/**
 * Суд владения (06:64, 02:74): правка единицы вне её своих путей — сигнал и строка следующего
 * брифа, не отказ (отказ вне копии — у `policy/permit`).
 */

export interface OwnershipDecision {
  verdict: 'inside' | 'outside';
  /** Изменённые файлы вне своих путей, по порядку входа. */
  outside: string[];
  reasons: string[];
}

/** Соседняя единица того же деления — строка раздела владения в брифе. */
export interface SiblingUnit {
  name: string;
  /** Роль куска плана (`unit.created.role`); нет — не названа. */
  role?: string;
  ownedPaths: readonly string[];
  /** Порядок по `after` (транзитивно) относительно единицы брифа. */
  order: 'before' | 'after' | 'parallel';
  /** Единица интеграции: путей не держит, проверяет всё целиком. */
  integration: boolean;
}

/** Сосед по делению для суда «чьё красное»: порядок и ход относительно единицы. */
export interface ConsequenceMate {
  unitId: string;
  name: string;
  /** Пути соседа сейчас: плановые и переданные ему. */
  paths: readonly string[];
  /** По `after` транзитивно: `earlier` — раньше единицы, `later` — позже, `parallel` — ни то ни другое. */
  relation: 'earlier' | 'later' | 'parallel';
  /** Сосед уже начат (не `planned` и не `blocked`): его копия выросла, файл из его ветки не взять. */
  started: boolean;
  /**
   * Сосед правит файлы сейчас: идущий позже — начат, идущий раньше — в работе или в круге ответа.
   * Нет поля — не правит (прежняя форма вида).
   */
  editing?: boolean;
  /** Единица интеграции ждёт и эту единицу, и этого соседа: целое судит она. */
  integration: boolean;
}

export interface ConsequenceView {
  /** Пути единицы сейчас: плановые и переданные ей. */
  own: readonly string[];
  mates: readonly ConsequenceMate[];
  foldCase: boolean;
}

/** Чей файл красного: свой или ничей; передаётся единице; судит интеграция; конфликт — взять нельзя. */
export type FileOwner = 'self' | 'share' | 'integration' | 'conflict';

export interface OwnershipConsequence {
  files: { path: string; owner: FileOwner; mates: string[] }[];
  /** Пути, которые единица получает, и единицы, чьими путями они названы. */
  share: { paths: string[]; from: string[] };
  reasons: string[];
}
