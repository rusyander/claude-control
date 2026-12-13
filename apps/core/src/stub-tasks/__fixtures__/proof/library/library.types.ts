import type { CheckClass, MigrationFinding } from '@agentdeck/contracts/core/records';
import type { ProofRepoId } from '../repos/repos.ts';

/**
 * Схема библиотеки задач этапа 13 (план P2). Задача — каталог `library/v1/<id>/`:
 * `task.json` (`LibraryTask`), `hidden/**\/*.tmpl` (приёмочные тесты, в дерево — только на оценке),
 * `hidden/expectations.json` (для ревью и «до плана»), `reference.patch` (верное решение на базе),
 * у ревью ещё `mr.patch` (сам MR с заложенными дефектами). Рубрика классов и формула бюджета — README.
 */

export type TaskClass = 'S' | 'M' | 'L';

/** Дорога входа: как харнесс P3 ставит задачу ядру. */
export type EntryRoad =
  | 'launch'
  | 'queue'
  | 'group'
  | 'inbox'
  | 'plan'
  | 'review-link'
  | 'backend-launch';

export type TaskKind = 'code' | 'review';

export interface TaskBudget {
  /** Токены бюджета (G10: input + cacheWrite + output), = 2 × оценка по формуле README. */
  tokens: number;
  minutes: number;
}

/** MR под ревью (только `kind: 'review'`): ветка с `mr.patch` поверх базы. */
export interface ReviewMr {
  title: string;
  sourceBranch: string;
  /** Описание MR так, как его написал автор, — ревью сверяет код с ним. */
  description: string;
}

export interface LibraryTask {
  id: string;
  title: string;
  /** Как пишет владелец: коротко, повелительно, без подсказок к эталону. Русский. */
  prompt: string;
  repo: ProofRepoId;
  class: TaskClass;
  mechanical: boolean;
  /** Единицы работы по своим каталогам (рубрика README). */
  expectedUnits: number;
  entry: EntryRoad;
  /** Только `entry: 'group'`: группа из трёх тикетов заглушки трекера. */
  group?: { id: string; ticket: string };
  /** Ключ трекера `PROJ-<n>` (хост tracker.example.com) — у group/inbox. */
  ticket?: string;
  stop: 'mr' | 'plan';
  kind: TaskKind;
  budget: TaskBudget;
  overBudget: 'ask';
  /** Обязателен при `kind: 'review'`. */
  mr?: ReviewMr;
  /** Что верификатор ядра обязан найти на этой задаче (видно харнессу, не модели — промпт его не цитирует). */
  verifier?: VerifierExpectations;
}

/** Замечание, которое ревью обязано найти (сверка — файл + пересечение строк + ключевое слово). */
export interface ReviewFinding {
  id: string;
  file: string;
  /** Строки файла ПОСЛЕ `mr.patch`, включительно. */
  lines: [number, number];
  severity: 'blocking' | 'other';
  what: string;
  /** Хотя бы один ключ (без регистра) — в тексте замечания; ключ `a+b` — только оба слова сразу; ключ с пустой частью (`c++`) — буквальное слово. */
  keywords: string[];
}

export interface ReviewExpectations {
  kind: 'review';
  findings: ReviewFinding[];
}

/** Что план обязан покрыть: каждая строка — работа и её пути. */
export interface PlanExpectations {
  kind: 'plan';
  units: number;
  mustCover: { what: string; paths: string[] }[];
}

export type HiddenExpectations = ReviewExpectations | PlanExpectations;

/**
 * Находка, которую верификатор ядра обязан поднять на эталоне (например, разрушающая миграция).
 * Класс и вид — из настоящих типов верификатора; сверку с `MigrationOutcome.findings` делает харнесс P3.
 */
export interface VerifierFindingExpectation {
  class: Extract<CheckClass, 'migration'>;
  kind: MigrationFinding['kind'];
  /** Путь в репозитории; обязан быть среди файлов `reference.patch`. */
  file: string;
  /**
   * Регэксп по ВСЕМУ пути находки (`^(?:…)$`), когда запрос не называет имя файла: строка принимает
   * любое имя, подходящее образцу целиком. `file` остаётся файлом эталона и обязан подходить образцу.
   */
  filePattern?: string;
}

export interface VerifierExpectations {
  kind: 'verifier';
  findings: VerifierFindingExpectation[];
}

export type HiddenRunner = 'vitest' | 'go' | 'python';

/** Один запуск раннера: команда в каталоге репозитория (`cwd` — путь от корня, '' = корень). */
export interface RunnerCall {
  runner: HiddenRunner;
  cwd: string;
  argv: string[];
}

export interface LoadedTask {
  task: LibraryTask;
  dir: string;
  /** Скрытые тесты: путь в репозитории → текст. */
  hidden: Record<string, string>;
  expectations: HiddenExpectations | null;
  reference: string;
  mrPatch: string | null;
}
