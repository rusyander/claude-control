/**
 * Числа одного прогона доказательства (этап 13, план P3 и §6): то, что харнесс кладёт в `run.json`
 * рядом с оценкой (скрытые тесты, мутации, утечка), и то, что этап 18 сравнивает с базой.
 * Считаются только по журналу задачи — тот же учёт, что у ядра (`economy/cost.ts`).
 */

export interface TokenSums {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cacheWrite1h: number;
  /** Токены бюджета (G10): input + cacheWrite + output. */
  budget: number;
  /** Относительная цена: подсказка (`promptCost`, ставки `RELATIVE_RATES`) плюс вывод по ставке выхода. */
  relCost: number;
  /**
   * Та же цена с весом модели (`modelFactor`: Opus 5, Sonnet 3, Haiku 1, неизвестная — как Opus):
   * сравнение руки с пониженной моделью и потолочной меряется ею, `relCost` весов не знает.
   */
  relCostW: number;
  /** Ходов модели (уникальных сообщений). */
  turns: number;
}

/** Расход по роли (вид шага) × CLI × модель; ход без найденного шага — роль `unknown`. */
export interface TokenRow extends TokenSums {
  role: string;
  adapter: string;
  model: string;
}

export interface RoleSteps {
  steps: number;
  /** Пропущенные шаги (`step.ended` `skipped`): не попытка — ни в первый круг, ни в переделки. */
  skipped: number;
  /** Шаги первого круга (round 0, без пропущенных) и сколько из них закончились `done`. */
  firstPassTotal: number;
  firstPassDone: number;
  /** Самый поздний круг роли: 0 — переделок не было. */
  maxRound: number;
}

/**
 * Один шаг журнала (`step.started` + первый `step.ended`), с выбором ступени (`decision` класса
 * `tier`) и первым сеансом шага. Из этих строк считаются и шаги `RunNumbers`, и сводка этапа 13
 * по роли × классу × ступени (`rollup/`): счёт шагов один.
 */
export interface StepFact {
  stepId: string;
  unitId: string;
  /** Вид шага сценария (`stepKind`). */
  kind: string;
  round: number;
  /** `null` — шаг не закончился в этом журнале. */
  outcome: 'done' | 'failed' | 'skipped' | null;
  startedAt: number;
  endedAt: number | null;
  /** Роль суда ступени (P138); нет суда или роли — вид шага. */
  role: string;
  /** Модель, как её просили (сеанс, затем суд ступени); `null` — модель по умолчанию CLI. */
  model: string | null;
  /** Модель, которую CLI подал первому сеансу шага (`session.started.modelServed`); `null` — не сказал. */
  modelServed: string | null;
  /** Откуда модель суда (`sources.model`: правка человека, строка роли, потолок…); `null` — суда нет. */
  modelSource: string | null;
  /** Рука шага по суду: потолок, подъём или понижение; `null` — суда нет (шаг ядра, старый журнал). */
  applied: 'ceiling' | 'raised' | 'lowered' | null;
  effort: string | null;
  /** Ступень вверх после провала (`tier.escalation`): причина и упёрлась ли в потолок. */
  escalation: { why: string; atCeiling: boolean } | null;
  /** Ступеней подъёма по обучению (`tier.promotion.rungs`); 0 — подъёма не было. */
  promotion: number;
  /** Сеансов модели шага; 0 — шаг самого ядра (проверка, публикация). */
  sessions: number;
}

export interface RunNumbers {
  version: 1;
  outcome: 'done' | 'cancelled' | 'failed' | 'open';
  times: {
    createdAt: number | null;
    /** Первый ответ человека — подтверждение постановки. */
    firstAnswerAt: number | null;
    firstEditAt: number | null;
    endedAt: number | null;
    wallMs: number | null;
  };
  tokens: { total: TokenSums; rows: TokenRow[] };
  /** Доля бюджетных токенов ходов, которых не привязать к шагу (сеанс без `session.started`). */
  unknownSpendShare: number;
  sessions: number;
  units: number;
  steps: Record<string, RoleSteps>;
  /** Шагов сверх первого круга (без пропущенных) — переделки. */
  rework: number;
  asks: { total: number; bySource: Record<string, number> };
  /** Вмешательства человека: ответы на вопросы + команды не от ядра и не от сеанса. */
  interventions: { count: number; kinds: Record<string, number> };
  agents: { spawned: number; subagents: number; background: number };
  decisions: Record<string, number>;
}
