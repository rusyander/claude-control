/** Строка, добавленная диффом — тип генератора ядра. */
export type { AddedLine } from '../../../verifier/mutate/derive.ts';

/** Мутант: строка `line` файла `file` из `from` становится `to`. */
export interface Mutant {
  file: string;
  line: number;
  from: string;
  to: string;
}

export interface MutantResult extends Mutant {
  killed: boolean;
  /** Строка на дереве не та, что в диффе, — мутант не считается. */
  skipped?: string;
}

export interface MutationScore {
  /** Изменённые моделью тесты, которыми бьются мутанты. */
  tests: string[];
  mutants: MutantResult[];
  killed: number;
  total: number;
  /** killed / total; `null` — счёта нет, причина в `reason`. */
  score: number | null;
  reason?: string;
}
