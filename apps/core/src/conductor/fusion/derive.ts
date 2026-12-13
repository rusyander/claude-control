import type { Scenario, StepDef, TaskClass } from '@agentdeck/contracts/core/scenario';
import type { TaskFoldState } from '../../journal/reduce/reduce.types.ts';
import { fusionPlannersOf } from './pool.ts';

/**
 * Шаги планов-кандидатов (P229a, развилка A5). Их определения — не строки сценария, а производные
 * от шага плана задачи (`withFusion`), как определения передач (`withHandOffs`, P228): задача, при
 * создании которой слияние было включено (`task.created.lead.fusion`), получает шаг
 * `plan-fusion-<k>` на каждого планировщика своего набора, а шаг плана — их в `after`. Сценарий
 * пресета не меняется и версии не получает; задача без закрепления видит сценарий тем же объектом.
 *
 * Кандидат — вид `plan` (только чтение, куски по договору плана), но не точка деления: его куски
 * читает только судья, на деление идут куски судьи. Он идёт только у задач L и XL, один раз (без
 * кругов и свежей попытки), под своим сроком; провал слота задачу не роняет (`next.ts`).
 */

export const FUSION_DEF_PREFIX = 'plan-fusion-';
/** Срок кандидата (минуты рабочего времени): каждый слот — лишний сеанс плана. */
export const FUSION_CANDIDATE_MINUTES = 20;
/** Классы задач, у которых кандидаты идут (A5: слияние — для крупных задач). */
export const FUSION_CLASSES: readonly TaskClass[] = ['L', 'XL'];

/** Текст шага кандидата: независимый план, только куски, ничего вне плана. */
export const FUSION_CANDIDATE_TEXT = [
  'You write an independent CANDIDATE plan for this task. Another model will judge it against other candidates and may take it as is, merge parts of it, or write its own.',
  'Plan exactly as the plan contract asks and call step_done with units only: no extracted requirements, no requirementsReview, no fusion field.',
  'Read only; edit nothing. Your units are never split as is: the judge decides.',
].join('\n');

const DIGITS = '123456789';

/** `plan-fusion-<k>`, k — от 1 до 9 одной цифрой; разбор по символам — в модуле решений нет regex (P32). */
export function fusionSlotOf(id: string): number | null {
  if (!id.startsWith(FUSION_DEF_PREFIX)) return null;
  const n = id.slice(FUSION_DEF_PREFIX.length);
  if (n.length !== 1 || !DIGITS.includes(n)) return null;
  return Number(n);
}

export function isFusionDefId(id: string): boolean {
  return fusionSlotOf(id) !== null;
}

export function fusionDefId(slot: number): string {
  return `${FUSION_DEF_PREFIX}${slot}`;
}

/** Задача закреплена со слиянием при создании. */
export function fusionPinned(state: TaskFoldState): boolean {
  return state.created?.lead?.fusion === true;
}

/**
 * Шаг плана, который станет судьёй: первая точка деления вида `plan`, не производный кандидат.
 * Только `plan`: кандидаты производятся этого вида, бриф судьи собирается и вердикт `fusion` в
 * `step_done` разрешён только ему (`STEP_DONE_KIND_FIELDS.fusion`, `step-done.ts`) — точка деления
 * вида `split` запускала бы кандидатов, которых судья не видит. Нет такого — слияния нет.
 */
export function fusionTargetOf(scenario: Scenario): StepDef | null {
  return scenario.steps.find((d) => d.kind === 'plan' && !isFusionDefId(d.id)) ?? null;
}

function candidateDef(target: StepDef, slot: number): StepDef {
  const { routes: _routes, ...model } = target.model;
  return {
    id: fusionDefId(slot),
    kind: 'plan',
    title: `Candidate plan ${slot}`,
    after: [...target.after],
    knowledge: { ...target.knowledge, text: FUSION_CANDIDATE_TEXT },
    // Маршрут слота решает его тройка (`fusionSlot` суда `tier`), не маршруты шага плана.
    model,
    checks: { mid: 'none', required: [] },
    roundCap: 0,
    budget: { minutes: FUSION_CANDIDATE_MINUTES },
    overBudget: 'stop',
    userLayer: target.userLayer,
    gate: [],
    onlyFor: [...FUSION_CLASSES],
  };
}

/**
 * Сценарий задачи с шагами кандидатов. Не закреплена, нет судьи, нет планировщиков или id занят
 * шагом автора — сценарий тем же объектом.
 */
export function withFusion(scenario: Scenario, state: TaskFoldState): Scenario {
  if (!fusionPinned(state)) return scenario;
  const target = fusionTargetOf(scenario);
  if (!target) return scenario;
  if (scenario.steps.some((d) => isFusionDefId(d.id))) return scenario;
  const planners = fusionPlannersOf(state);
  if (planners.length === 0) return scenario;
  const extra = planners.map((p) => candidateDef(target, p.slot));
  const ids = extra.map((d) => d.id);
  const steps = scenario.steps.map((d) =>
    d.id === target.id ? { ...d, after: [...d.after, ...ids] } : d,
  );
  return { ...scenario, steps: [...steps, ...extra] };
}

/** Шаг `defId` — судья слияния задачи: её точка деления при закреплении и хотя бы одном слоте. */
export function isFusionJudge(scenario: Scenario, state: TaskFoldState, defId: string): boolean {
  if (!fusionPinned(state) || fusionPlannersOf(state).length === 0) return false;
  return fusionTargetOf(scenario)?.id === defId;
}
