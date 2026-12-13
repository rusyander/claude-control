import type { CapabilityClass, CliRunFacts } from './types.ts';

/** Подъём усилия ядром доходит до этой ступени, не выше (03:143). */
export const EFFORT_RAISE_CAP = 'xhigh';
/** Это усилие ядро само не выбирает никогда (03:143 «never max»): только правка человека. */
export const EFFORT_NEVER = 'max';

/**
 * Пол шага плана ядра (P213): модель по выбору `standard`/`strongest` и усилие — высшее, которое
 * ядро выбирает само. `null` — у CLI нет ступеней модели (CLI берёт свою) или нет глубины.
 */
export interface PlanFloorFacts {
  standard: string | null;
  strongest: string | null;
  effort: string | null;
}

/**
 * Лестница уровня шага ядра (03 §Economy) по фактам CLI: модели от слабой к сильной — имена,
 * которые CLI принимает (`modelRungs[].model`), с приставками полных имён той же ступени по
 * индексу, и усилие от низкого к высокому (`effort.values`). Своей копии значений здесь нет:
 * лестница — проекция тех же фактов, что запуск и каталог панели.
 */
export interface TierLadderFacts {
  models: string[];
  /** Другие имена ступени `models[i]` — приставки полных id; ранг у них тот же. */
  aliases: string[][];
  efforts: string[];
  /** Потолок автоматики (`CliRunFacts.autoCeiling`): эскалация и обучение выше не поднимают. */
  autoCeiling?: string;
  /** Пол шага плана (`planFloorOf`): один источник для суда ядра и оценки. */
  planFloor: PlanFloorFacts;
}

/**
 * Пол плана по фактам CLI. Модель — объявленные `planFloor` имена, если оба — ступени; иначе
 * верхняя ступень для обоих (план идёт на сильнейшей модели своего CLI); ступеней нет — `null`.
 * Усилие — последнее из `effort.values`, не `max` и не выше `xhigh`.
 */
export function planFloorOf(facts: CliRunFacts): PlanFloorFacts {
  const rungs = (facts.modelRungs ?? []).map((rung) => rung.model);
  const declared = facts.planFloor;
  const top = rungs[rungs.length - 1] ?? null;
  const both =
    declared !== undefined &&
    rungs.includes(declared.standard) &&
    rungs.includes(declared.strongest);
  const values = facts.effort?.values ?? [];
  const cap = values.indexOf(EFFORT_RAISE_CAP);
  const allowed = values.filter((e, i) => e !== EFFORT_NEVER && (cap < 0 || i <= cap));
  return {
    standard: both ? declared.standard : top,
    strongest: both ? declared.strongest : top,
    effort: allowed[allowed.length - 1] ?? null,
  };
}

/** `undefined` — у CLI нет ни ступеней модели, ни глубины: сравнить и сдвинуть нечем. */
export function tierLadderOf(facts: CliRunFacts): TierLadderFacts | undefined {
  const rungs = facts.modelRungs ?? [];
  const efforts = facts.effort?.values ?? [];
  if (rungs.length === 0 && efforts.length === 0) return undefined;
  // Потолок — только ступень этой же лестницы: имя вне её ничего бы не ограничило молча.
  const ceiling = rungs.some((rung) => rung.model === facts.autoCeiling)
    ? { autoCeiling: facts.autoCeiling as string }
    : {};
  return {
    models: rungs.map((rung) => rung.model),
    aliases: rungs.map((rung) => [...rung.ids]),
    efforts: [...efforts],
    ...ceiling,
    planFloor: planFloorOf(facts),
  };
}

/**
 * Факты способности CLI (этап 18, §3.2): класс каждой ступени с её именами и класс по умолчанию.
 * `undefined` — CLI не назвал ни одного класса: всё, что на нём идёт, — `unknown` для суда.
 */
export interface CapabilityFactsShape {
  rungs: { model: string; ids: string[]; capability: CapabilityClass }[];
  defaultCapability?: CapabilityClass;
  /** Семейства по шаблону имени (F-111); объявлены — набор замкнут, чужое имя `unknown`. */
  names?: { pattern: string; capability: CapabilityClass }[];
}

export function capabilityFactsOf(facts: CliRunFacts): CapabilityFactsShape | undefined {
  const rungs = (facts.modelRungs ?? []).map((r) => ({
    model: r.model,
    ids: [...r.ids],
    capability: r.capability,
  }));
  const names = (facts.modelClassNames ?? []).map((n) => ({ ...n }));
  if (rungs.length === 0 && names.length === 0 && facts.defaultCapability === undefined)
    return undefined;
  return {
    rungs,
    ...(facts.defaultCapability ? { defaultCapability: facts.defaultCapability } : {}),
    ...(names.length > 0 ? { names } : {}),
  };
}
