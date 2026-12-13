import type { JournalLine } from '@agentdeck/contracts/core/journal';
import type { OracleVerdict } from '../../../../economy/econ/oracle.ts';
import type { RunNumbers, StepFact } from '../numbers.types.ts';

/**
 * Сводка чисел этапа 13 по многим прогонам (план P14): таблица задач и список s11 №1-11. Каждое
 * число называет своё n; ниже порога — «не доказано», без числа (R3: по прогону на задачу).
 */

/** Нужное сводке из `run.json` прогона (`tools/qa/proof/collect.mjs`). */
export interface RunJson {
  libraryTask: string;
  coreTaskId: string;
  arm?: string;
  road?: string;
  class?: string;
  kind?: string;
  stop?: string;
  startedAt?: number;
  budget?: { tokens?: number; minutes?: number } | null;
  setupCmdIds?: string[];
  provenance?: { coreSha?: string; treeSha?: string; dirty?: boolean } | null;
  evaluation?: { passed?: boolean } | null;
  verdict?: { passed?: boolean } | null;
  /** Пресет прогона (`runMetaOf`): у ноги «один агент» — `solo`. */
  preset?: string;
  /** Флаги прогона (`runFlagsOf`): сводке нужны наложение настройки и пресет. */
  flags?: { configOverlay?: string | null; preset?: string | null } | null;
  /** Блок прогона «один агент» (`tools/qa/proof/solo.mjs` `recordSolo`): пункты `solo:`. */
  solo?: {
    scenario?: string;
    checks?: { what?: string; ok?: boolean | null; detail?: string }[];
  } | null;
}

/** Ноги P7 вне базового плеча: один агент, запасной ход, повтор базы (шум). */
export type LegName = 'solo' | 'fallback' | 'noise';

/** Читатель журнала задачи: каталог задачи и её id → строки по порядку. */
export type ReadLines = (taskDir: string, taskId: string) => readonly JournalLine[];

export interface LoadedRun {
  /** Имя каталога прогона (без пути). */
  name: string;
  run: RunJson;
  parent: readonly JournalLine[] | null;
  /** Журналы детей XL (`children/<id>/`), по id. */
  children: (readonly JournalLine[])[];
  errors: string[];
}

export interface RunStep extends StepFact {
  /** Класс задачи журнала шага (последний `classify`, у ребёнка без своего — родителя). */
  cls: string | null;
}

/** Факты одного прогона: родитель + дети XL, счёт — `numbersOf` и `stepFactsOf` по каждому журналу. */
export interface RunFacts {
  libraryId: string;
  run: string;
  road: string | null;
  kind: string | null;
  stop: string | null;
  authorClass: string | null;
  classifierClass: string | null;
  mechanical: boolean | null;
  passed: boolean | null;
  hidden: boolean | null;
  outcome: RunNumbers['outcome'];
  wallMs: number | null;
  launchToAskMs: number | null;
  launchToConfirmMs: number | null;
  budgetTokens: number | null;
  estimateTokens: number | null;
  spentTokens: number;
  relCost: number;
  /** Та же цена с весом модели (`numbers.ts` `relCostW`): ею меряется сравнение рук. */
  relCostW: number;
  unknownTokens: number;
  journals: number;
  sessions: number;
  units: number;
  rework: number;
  steps: RunStep[];
  asks: Record<string, number>;
  interventions: number;
  agents: RunNumbers['agents'];
  budgetAsks: { asked: number; answers: Record<string, number> };
  scheduleWaits: number;
  leases: number;
  maxParallel: number;
  signals: Record<string, number>;
  errors: string[];
  /** `false` — журнал задачи или ребёнка не прочитан: прогон в таблице, но вне n и чисел. */
  counted: boolean;
}

export type MetricStatus = 'measured' | 'not-proven' | 'not-checked';

export interface Metric {
  name: string;
  n: number;
  min: number;
  /** Доля по шагам: из скольких задач шаги. Порог держат и шаги, и задачи — шаги одной задачи не независимы. */
  tasks?: number;
  /** Посчитанное значение — для машины; человеку оно показывается только при `measured`. */
  observed: number | null;
  value: number | null;
  status: MetricStatus;
  unit: 'share' | 'ratio' | 'ms' | 'count' | 'mean';
  why?: string;
}

export interface Table {
  title: string;
  head: string[];
  rows: (string | number | null)[][];
}

export interface Item {
  id: number;
  title: string;
  metrics: Metric[];
  tables: Table[];
  notes: string[];
}

/** Ноги вне базового плеча; нет ноги — пункт «не проверено — нет прогона …». */
export interface Legs {
  /** P7: одиночные пары (каталог плеча). */
  solo?: LoadedRun[];
  /** P7: одна задача одним агентом против параллели (каталог плеча). */
  fallback?: LoadedRun[];
  /** P7: повтор базы той же настройкой — полоса шума от прогона к прогону. */
  noise?: LoadedRun[];
  /** P7: замены в ногах (`loadLeg().replaced`) — своя строка в md. */
  legReplaced?: Partial<Record<LegName, number>>;
  /** Замер наблюдателя (`observer-harness/measure.ts` `Measurement`, JSON). */
  observer?: ObserverLeg;
  /** P11: местная модель — задержка ленты до экрана и опросы `/slots` в простое. */
  local?: LocalLeg;
  /** Замер панели: задержка SSE против `at` журнала. */
  sse?: { lagMs: number[] };
  /** P4a: итог кейсов распределителя из блока тестов. */
  p4a?: { cases: { id: string; status: string }[] };
}

export interface ObserverLeg {
  rows: {
    signal: string;
    runs: number;
    falsePositives: number;
    fpRate: number;
    fpThreshold: number;
  }[];
  fpViolations?: unknown[];
}

/** Блок `run.local` прогона P11 (`tools/qa/proof-run.mjs`): что сводке из него нужно. */
export interface LocalLeg {
  runs: {
    name: string;
    /** `real` — своя модель, `fake` — подставной раннер (`local-dry`): его числа не замер. */
    mode: string | null;
    /** `idleSlotPolls`: лишние опросы в простое; `measured: false` — журнал без запросов. */
    slots: { measured?: boolean; idle?: number; total?: number; reason?: string } | null;
    /** `feedStaleness`: свежесть ленты этапа, пока запрос в полёте (не до экрана). */
    feed: { measured?: boolean; medianMs?: number; busy?: number; detail?: string } | null;
  }[];
  errors: string[];
}

export interface EconOut {
  verdict: OracleVerdict['verdict'];
  pairs: number;
  /** Порог пар оракула (`MIN_PAIRS`): ниже — согласие и полосы групп только в JSON. */
  minPairs: number;
  agreement: number;
  groups: OracleVerdict['groups'];
  learned: OracleVerdict['learned'];
  samples: { resumes: number; fresh: number; sessions: number };
  reasons: string[];
  gaps: string[];
}

export interface RollupInput {
  kind: 'frozen' | 'arm' | 'run';
  arm: string | null;
  runs: { libraryId: string; run: string }[];
  superseded: number;
  /** Прогоны с непрочитанным журналом: в таблице задач, но вне n. */
  uncounted: number;
  /** Поздние прогоны с непрочитанным журналом, вместо которых взят прежний читаемый. */
  replaced: number;
  /** Ноги P7: прогонов вне чисел (журнал не прочитан или нога не выдержала своих условий; названы в ошибках). */
  legUncounted: Partial<Record<LegName, number>>;
  /** Ноги P7: поздних прогонов с непрочитанным журналом, вместо которых взят прежний. */
  legReplaced: Partial<Record<LegName, number>>;
  treeShas: string[];
  /** Код каждой поданной ноги (`provenance.treeSha` её прогонов): нога может идти на другом дереве, чем база. */
  legTreeShas: Partial<Record<LegName, string[]>>;
}

/** Строка полосы шума: база и повтор одной задачи — пары значений `[база, повтор]` и отношения повтор / база. */
export interface NoiseRow {
  libraryId: string;
  passed: [boolean | null, boolean | null];
  spentTokens: [number, number];
  wallMs: [number | null, number | null];
  relCostW: [number, number];
  units: [number, number];
  cls: [string | null, string | null];
  ratios: { tokens: number | null; wall: number | null; relCostW: number | null };
}

/** Полоса шума: наименьшее и наибольшее отношение повтор / база по задачам (`null` — отношений нет). */
export interface NoiseBand {
  n: number;
  rows: NoiseRow[];
  band: {
    tokens: [number, number] | null;
    wall: [number, number] | null;
    relCostW: [number, number] | null;
  };
}

export interface Rollup {
  version: 1;
  minN: number;
  input: RollupInput;
  tasks: Record<string, string | number | boolean | null>[];
  items: Item[];
  /** Полоса шума по повторам P7; нет ноги noise — `null`. */
  noise: NoiseBand | null;
  econ: EconOut;
  errors: string[];
}
