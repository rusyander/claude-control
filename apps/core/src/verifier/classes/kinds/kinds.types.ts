import type { WorkKind } from '@agentdeck/contracts/core/risk';

/**
 * Договор класса проверки вида работы (этап 18, WP6, P227) — один на любой репозиторий: класс
 * сам называет, какие пути его (`covers`), читает файлы только через вход (`read`/`exists`/`list`,
 * чистая функция без своего ввода-вывода) и отвечает вердиктом с находками. Тронутых файлов его
 * вида нет — `unknown`, а не `pass`: зелёного «по отсутствию» класс не даёт. Файл, который класс
 * не умеет разобрать (формат вне его досягаемости), — тоже `unknown` по этому файлу, не находка.
 */

export type KindClassId = 'translation' | 'docs' | 'config';

export interface KindRiskRule {
  name: string;
  tier: 'R0' | 'R1' | 'R2' | 'R3';
  why: string;
}

export interface KindCheckInput {
  /** Тронутые куском файлы (от корня репозитория, прямые слэши); удалённые — тоже здесь. */
  changed: readonly string[];
  /** Текст файла копии; `null` — файла нет (или не прочитался). */
  read(path: string): string | null;
  /** Путь есть в копии (файл или каталог). */
  exists(path: string): boolean;
  /** Имена в каталоге копии; `null` — каталога нет. */
  list(dir: string): readonly string[] | null;
  /**
   * Правила путей риска (опись ядра `riskPathsOf`); класс части `verifier` её не импортирует —
   * подаёт проводка. Нет — путь риска не судится, причина названа.
   */
  riskOf?: (path: string) => readonly KindRiskRule[];
  /**
   * Дерево ДО правки (основа единицы): класс судит правку, а не файл — находка, что была в основе,
   * шаг не красит. Нет — файл судится целиком.
   */
  base?: {
    read(path: string): string | null;
    exists(path: string): boolean;
  };
}

export interface KindFinding {
  /** Правило: `key-missing`, `placeholder-mismatch`, `icu-syntax`, `parse`, `link-broken`, … */
  rule: string;
  file: string;
  detail: string;
}

export interface KindOutcome {
  class: KindClassId;
  verdict: 'pass' | 'fail' | 'unknown';
  findings: KindFinding[];
  /** Файлы, которые класс судил. */
  files: string[];
  reasons: string[];
  /** Высшая ступень риска путей, которые класс увидел (CI и выкладка — R3); нет — `null`. */
  risk: KindRiskRule['tier'] | null;
}

export interface KindCheckClass {
  id: KindClassId;
  /** Вид работы, чью правку класс принимает (`decideRisk` → `workKind`). */
  kind: WorkKind;
  /** Маски путей класса (как `.gitignore`). */
  globs: readonly string[];
  run(input: KindCheckInput): KindOutcome;
}
