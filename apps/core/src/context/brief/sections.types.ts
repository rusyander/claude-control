/** Тетрадь задачи в копии (порт `task-notebook`): путь от корня копии и прочитанный текст. */
export interface NotebookRef {
  path: string;
  /** `null` — файла нет или он не прочитался: бриф называет путь, но не тело. */
  text: string | null;
}

export interface DoneStepRef {
  title: string;
  kind: string;
  outcome: 'done' | 'failed' | 'skipped';
}

/** Состояние единицы для нового разговора (порт `cold-brief`): факты собраны ядром один раз. */
export interface HandoffInput {
  doneSteps: readonly DoneStepRef[];
  /** Изменённые файлы единицы против базы (`diffUnit`). */
  changedFiles: readonly string[];
  notebook?: NotebookRef;
}

/**
 * Прошлая попытка шага (W2-10): что провалилось и где об этом запись — ссылка, не пересказ.
 * Собирает обвязка из `routing.escalation.cause` шага или из решения `tier`.
 */
export interface PreviousAttemptRef {
  stepId: string;
  /** id записи провала (проверка, ревью, отказ); `null` — записи нет, только причина. */
  recordId: string | null;
  why: string;
  /** Уровень, на котором шаг идёт теперь; `null` — не поднят. */
  tier: string | null;
}

/**
 * Передача плана исполнителю единицы (D7): `handoff` заявления шага плана и кусок этой единицы
 * (`step_done.units[]`, если единицу родило деление). Собирает обвязка из свёртки.
 */
export interface PlanHandoffRef {
  planStepId: string;
  /** `step_done.handoff` шага плана; `null` — план передачи не написал. */
  handoff: string | null;
  /** Кусок этой единицы в плане; `null` — единица не из деления (план той же единицы). */
  piece: {
    name: string;
    role?: string;
    check?: string;
    acRefs?: readonly string[];
    inputs?: readonly { from: string; iface: string }[];
    spec?: { files?: readonly string[]; interface?: string; check?: string };
  } | null;
}

/** Находка ревью в брифе — номер и заголовок (порт `review-findings`); тело — в файле. */
export interface FindingRef {
  id: string;
  title: string;
}
