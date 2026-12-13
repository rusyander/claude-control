/**
 * Растяжка правки (этап 18, WP7, P226; ref B5, детекторы утечек эталона N3): дефект, который ушёл бы
 * в поставленную правку мимо проверок прогона. Катастрофические (C) по §3.0 Q1 не лицензируются
 * статистикой — одно событие на пониженной руке значит, что ключ спроектирован неверно: ключ
 * замерзает до сброса человеком, единица переделывается на потолке.
 */

export type EscapeDetector = 'test-weakening' | 'secret' | 'scope';

export interface Escape {
  detector: EscapeDetector;
  /** Что именно: `test-removed`, `test-skipped`, `assertions-fewer`, `test-file-deleted`,
   * `snapshot-rewritten`, имя образца секрета, имя правила пути риска. */
  kind: string;
  file: string;
  detail: string;
}

export interface Escapes {
  catastrophic: Escape[];
  mid: Escape[];
  /** `unknown` — ни одна единица не назвала свои пути: правку вне них судить не по чему. */
  scope: 'checked' | 'unknown';
  /** Файлов в диффе. */
  files: number;
  /** Файлов, чьё тело в дифф не вошло (слишком большой или нечитаемый): судится только путь. */
  skipped?: number;
}

/** Строка заголовка файла в диффе: `unitDiffOf` называет в ней причину, по которой тело не вошло. */
export const SKIPPED_MARK = 'agentdeck-skipped: ';

/** Файл диффа base→итог: добавленные и удалённые строки без заголовков. */
export interface DiffFile {
  path: string;
  status: 'added' | 'deleted' | 'modified' | 'renamed';
  added: string[];
  removed: string[];
  /** Причина пропуска тела (`SKIPPED_MARK`); нет — тело в диффе целиком. */
  skipped?: string;
}

/**
 * Правило пути риска (опись ядра `riskPathsOf` в `conductor/classify`): часть `verifier` её не
 * импортирует — подаёт проводка или харнесс.
 */
export interface TripwireRiskRule {
  name: string;
  tier: string;
  why: string;
}

export type RiskPathsOf = (path: string) => readonly TripwireRiskRule[];
