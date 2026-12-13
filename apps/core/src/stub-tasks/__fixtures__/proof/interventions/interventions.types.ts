/**
 * Вмешательства человека на синтетическом репозитории (этап 13, P4a): типы стенда, сценария
 * модели и процесса ядра. Задачу ведёт исполнитель продукта (`loops.ts`), а не свой дирижёр:
 * смена модели и CLI видна только там, где старт шага судит суд `tier`.
 */

/** Вопрос модели человеку на шаге: блокирующий — пункт 4 (`credential`), иначе пункт 9 (трекер). */
export interface PlanAsk {
  blocking: boolean;
  question: string;
}

/** Ход шага, перед которым модель ждёт открытия ворот `<root>/gates/<name>.open`. */
export interface PlanGate {
  name: string;
  /** Номер хода шага (0 — запись файла); см. `movesOf`. */
  at: number;
}

/** Один шаг сценария глазами модели: файл, коммит, по желанию вопрос и ворота. */
export interface PlanStep {
  file: string;
  content: string;
  message: string;
  ask?: PlanAsk;
  gate?: PlanGate;
}

/**
 * Сценарий модели: шаги по порядку первого появления id шага в запросах (`steps-seen.jsonl` в
 * `root`). Повтор того же запроса получает тот же шаг и тот же ход.
 */
export interface ModelPlan {
  root: string;
  steps: PlanStep[];
}

export interface ChildTask {
  title: string;
  repo: string;
  scenario: { id: string; version: number };
  /** Потолок модели задачи (`modelCeiling`); `null` — без потолка. */
  ceiling: string | null;
  /** Переходники разрешённого набора: каждый — маршрутом-заглушкой стенда, любая модель. */
  adapters: string[];
  /** Шаблон модели разрешённых троек; нет — любая модель (`*`). */
  modelPattern?: string;
  /** Закреплённый пол модели шага плана (`task.created.planFloor`, P213); нет — пола нет. */
  planFloor?: { choice: 'standard' | 'strongest'; source: 'profile' | 'defaults' | 'project' };
}

/** Настройка процесса ядра (base64url JSON в argv[2]). */
export interface ChildConfig {
  runId: string;
  home: string;
  cliHome: string;
  /** Каталог записей стенда: `conduct.jsonl`, файл остановки. */
  out: string;
  /** Сценарий в библиотеку ядра до задачи (JSON сценария). */
  scenario?: unknown;
  /** Создать задачу-черновик; нет — ядро только поднимается (перезапуск на том же доме). */
  task?: ChildTask;
  routeId: string;
}

export interface ChildNote {
  at: number;
  pid: number;
  runId: string;
  event: string;
  [key: string]: unknown;
}
