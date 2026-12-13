import type {
  Capability,
  CapabilityClass,
  DelegationDifficulty,
} from '@agentdeck/contracts/core/capability';
import type { FirstPassSample, LearnedKey, LoweringState } from '@agentdeck/contracts/core/economy';
import type { LeadRole, TaskClass } from '@agentdeck/contracts/core/lead';
import type { RiskTier, WorkKind } from '@agentdeck/contracts/core/risk';

/** Один шаг прошлой задачи — образец выученного (03 §Economy, порт смысла `lowered-journal`). */
export interface StepSample {
  key: LearnedKey;
  /** Токены бюджета шага (G10) по всем его сеансам, подагенты включены. */
  tokens: number;
  /** Активное время шага, мс: стена минус сон машины (`clock.jump`). */
  activeMs: number;
  /** Ходов модели (без остатков и подагентов). */
  turns: number;
  outcome: 'done' | 'failed' | 'skipped';
  /** Модель шага была понижена уровнем `lower-if-mechanical`. */
  lowered: boolean;
  /**
   * Проба первого прохода (этап 11, P140): только первая попытка шага сценария в единице; `null`
   * — повтор, шаг без исхода или вклад кэша v2 (проб тогда не снимали).
   */
  firstPass: FirstPassSample | null;
}

/** Задача целиком — образец оценки до запуска. */
export interface TaskSample {
  taskId: string;
  projects: string[];
  scenarioId: string | null;
  tokens: number;
  activeMs: number;
  outcome: 'done' | 'cancelled' | 'failed';
}

/**
 * Вклад одного законченного журнала: шаги без правок человека, сама задача и длительности
 * вызовов инструментов по классу действия (`tool.event.ms`, этап 8 — порог тишины сессии).
 */
export interface JournalSamples {
  steps: StepSample[];
  task: TaskSample;
  toolMs: Record<string, number[]>;
  /**
   * Длительности законченных сеансов задачи, мс активного времени (`session.started` → переход
   * `exited` из живого состояния, минус сон машины): сколько сеанс держит место распределителя.
   * Сеансы чата (вне счёта мест), потерянные и не стартовавшие не входят. Нет поля — вклад кэша,
   * записанный до него: `readLearned` пересобирает такой вклад из журнала.
   */
  sessionMs?: number[];
}

/** Меньше образцов класса — p95 вызова не выучен: порог тишины берёт значение спеки (F9). */
export const TOOL_P95_MIN_SAMPLES = 20;

export interface LearnedStats {
  runs: number;
  failures: number;
  /** Падения на пониженной модели: этот ключ больше не понижается (03:144). */
  loweredFailures: number;
  p90Tokens: number;
  p90Minutes: number;
  medianTurns: number;
}

/** Выученное по ключам и задачам; `skipped` — нечитаемые журналы, названы, не молча. */
export interface LearnedTable {
  byKey: Record<string, LearnedStats>;
  /** По виду шага проекта, без переходника и модели: бюджет шага до первого прогона на модели. */
  byKind: Record<string, LearnedStats>;
  tasks: TaskSample[];
  skipped: number;
  /**
   * p95 длительности вызова инструмента, мс, по классу действия (`tool.event.effectClass`) — только
   * классы с не меньше чем `TOOL_P95_MIN_SAMPLES` образцами. Нет поля — таблица собрана без
   * истории вызовов (тестовая таблица оценки); пустой объект — история есть, класса не выучено.
   */
  toolMsP95?: Record<string, number>;
  /**
   * Медиана длительности законченного сеанса по всем журналам (`JournalSamples.sessionMs`) и
   * число образцов; образцов нет — `medianMs: null` (ожидание места не оценивается, не выдумывается).
   * Нет поля — таблица собрана без истории сеансов (тестовая таблица оценки).
   */
  sessions?: { medianMs: number | null; samples: number };
  /**
   * Пробы первого прохода по ключу (`keyOf`, роль входит), по времени, все с последнего сброса —
   * подъём судит последние `promotion.window` из них (`promotionOf`; окно не больше
   * `FIRST_PASS_RING_MAX`).
   */
  firstPass?: Record<string, FirstPassSample[]>;
  /**
   * Этап 18: ключ каждой строки `firstPass` целиком — совокупность по классу способности (P201)
   * и разжалование делегата судят по проекту и роли, не разбирая строку ключа.
   */
  firstPassKeys?: Record<string, LearnedKey>;
  /** Сбросы ключей человеком (`learned-reset`): пробы до `at` не считаются. */
  resets?: Record<string, LearnedReset>;
}

/**
 * Класс модели по НЫНЕШНЕЙ таблице классов (сборка ядра даёт `capabilityOf` над фактами
 * поставщиков и строками человека): им `learnFrom` выводит класс пробы без записанного класса —
 * проба помечена `capabilityBasis: 'inferred'`. Вывод в кэш не пишется: правка таблицы классов
 * меняет вывод при следующем чтении, а не застревает в кэше.
 */
export type CapabilityResolver = (
  adapter: string,
  route: string,
  model: string | null,
  /** Проект пробы (`LearnedKey.project`): строка класса проекта заменяет строку машины, как у суда `tier`. */
  project: string | null,
) => Capability;

export interface LearnOptions {
  capabilityOf?: CapabilityResolver;
}

/**
 * Вход `loweringOf` (этап 18, ref §3.0 Q5): ключ базового выбора потолка (пробы обеих рук лежат под
 * ним), вид работы, ступень риска и класс задачи — ключ понижения внутри него.
 */
export interface LoweringQuery {
  key: LearnedKey;
  workKind: WorkKind;
  riskTier: RiskTier;
  class: TaskClass | null;
  /** Ступень на одну ниже потолка на лестнице D и её класс; `null` — ниже ступени нет. */
  lowerTo: { model: string; capability: Capability } | null;
  /** Потолок поставлен человеком (F6: тогда ступень ниже `autoFloor` допустима). */
  ceilingHuman: boolean;
  /** Подъём по обучению ключа потолка (`learnedRaiseOf`): > 0 — понижения нет. */
  promotionRungs: number;
  /**
   * Модель и версия CLI, которые дорога отдаст сейчас: другая, чем у доказательства, — испытание. Сборка
   * ядра подаёт только версию (`cliVersion`): модель до запуска сеанса дорога не знает, а `served`
   * вход принимает от любой сборки, которая её назовёт.
   */
  current?: { served?: string | null; cliVersion?: string | null };
}

export interface LoweringOutcome {
  state: LoweringState;
  /** Доля единиц, которые `probing` понижает (по ступени риска); в других состояниях — 0. */
  probeShare: number;
  /** Доля единиц, которые `lowered-default` держит на потолке; в других состояниях — 0. */
  holdout: number;
  /** Чистых пониженных проб подряд с последнего сброса счёта и сколько нужно до `lowered-default`. */
  clean: number;
  needed: number;
  /** id проб чистой серии; у `frozen` — id пробы с растяжкой. */
  evidence: string[];
  why: string[];
}

/** Рука единицы по исходу `loweringOf`: детерминирована по (задача, единица). */
export interface LoweringArmPick {
  arm: 'lowered' | 'ceiling';
  probe: boolean;
  holdout: boolean;
  /** Корзина 0–99 единицы (FNV-1a): проба и удержание берут разные соли. */
  bucket: number;
}

/** Вход разжалования делегата (§3.7): маршрут делегата и проект × роль куска. */
export interface DemotionQuery {
  project: string;
  role: LeadRole;
  adapter: string;
  route: string;
  model: string | null;
  /** Класс модели делегата: дан — холодный маршрут судится по совокупности класса (P201). */
  capability?: CapabilityClass;
  difficulty?: DelegationDifficulty;
}

export interface DemotionOutcome {
  demoted: boolean;
  rate: number | null;
  passed: number;
  samples: number;
  /** По своим пробам маршрута, по совокупности класса или проб не хватило (`null`). */
  basis: 'route' | 'capability' | null;
  why: string;
}

/** Сброс ключа обучения командой человека: подъём снят, счёт проб начинается заново. */
export interface LearnedReset {
  at: number;
  cmdId: string;
}

/**
 * Кэш `<home>/cache/learned.json`: вклад каждого законченного журнала, пересобирается с нуля.
 * Версия 2 — вклад несёт `toolMs`; кэш версии 1 его не знает и пересобирается из журналов.
 * Версия 3 (этап 11) — ключ несёт роль, шаг — пробу первого прохода, кэш — сбросы ключей
 * человеком (их нет в журналах задач: сброс — команда ядра, не строка задачи). Кэш v2 поднимается
 * (`upcastLearnedCache`): роль — роль вида шага, пробы нет, строки и числа те же.
 * Версия 4 (этап 18) — проба несёт руку (потолок, понижение, делегат), вид работы, риск, модель и
 * версию CLI, переделку и растяжку. Кэш v3 пересобирается из журналов: его пробы без руки, и
 * пониженные пробы остались бы в кольце потолка (ref B1), а версию и переделку знает только журнал.
 */
export interface LearnedCache {
  version: 4;
  journals: Record<string, JournalSamples>;
  resets: Record<string, LearnedReset>;
}
