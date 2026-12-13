import type { WindowDecision } from '@agentdeck/contracts/core/economy';
import { modelRank, topEffort } from './tier-ladder.ts';
import { modelMatches } from './tier-started.ts';
import type { AllowedRoute, TierInput, TierLadder, TierPick, TierSkip } from './tier.types.ts';
import { routeWait } from './window/index.ts';

/**
 * Ступень ниже из-за длинного окна (P214, D5): окно подписки на 99 % и выше со сбросом дальше
 * 5 ч (или неизвестным) не держит шаг до сброса — шаг идёт следующей ступенью модели вниз на том
 * же CLI и маршруте, на высшем усилии, которое ядро выбирает само. Ступени ниже нет (модель
 * назвал человек, у CLI нет лестницы, ниже под шаблоном пусто) — маршрут держится, как прежде.
 */

/** Ступень ниже под шаблоном маршрута; запись, не подходящая под шаблон, пропускается вниз. */
export function lowerModel(
  ladder: TierLadder | undefined,
  model: string | null,
  pattern: string,
): string | null {
  const rank = modelRank(ladder, model);
  if (!ladder || rank === null) return null;
  for (let i = rank - 1; i >= 0; i -= 1) {
    const entry = ladder.models[i] as string;
    if (modelMatches(pattern, entry)) return entry;
  }
  return null;
}

export interface WindowSplit {
  skipped: TierSkip[];
  /** Маршрут → имя длинного окна: держат его только пары `stepDown`. */
  stepDown: Map<AllowedRoute, string | null>;
}

/**
 * Маршруты, на которых шаг ждёт окно (P122, судит `routeWait`), и кандидаты ступени ниже:
 * маршрут, чьи держащие пары все `stepDown`, не пропускается.
 */
export function splitWindows(input: TierInput, candidates: readonly AllowedRoute[]): WindowSplit {
  const out: WindowSplit = { skipped: [], stepDown: new Map() };
  const cls = input.stepClass ?? 'work';
  for (const route of candidates) {
    const mine = (input.windows ?? []).filter((w) => w.routeId === route.route.id);
    const wait = routeWait(mine, cls);
    const first = wait.by[0];
    if (!wait.wait || !first) continue;
    if (wait.by.every((d: WindowDecision) => d.stepDown))
      out.stepDown.set(route, first.window ?? null);
    else out.skipped.push({ route, verdict: first.verdict });
  }
  return out;
}

/**
 * От какой ступени шагать вниз: выбранная модель, иначе потолок автоматики, иначе верх лестницы.
 * У шага плана выбранная модель — уже модель пола (потолок поднят до неё, `liftCeiling`), так что
 * пол уступает ровно на ступень.
 */
export function stepDownBase(
  input: TierInput,
  route: AllowedRoute,
  picked: string | null,
): string | null {
  const ladder = input.ladders?.[route.adapter];
  return picked ?? ladder?.autoCeiling ?? ladder?.models.at(-1) ?? null;
}

/**
 * Почему кандидат ступени ниже всё-таки держится; `null` — годен. `picked` — модель маршрута до
 * уровней (тот же суд модели, что у выбора).
 */
export function stepDownBlock(
  input: TierInput,
  route: AllowedRoute,
  picked: string | null,
  modelHuman: boolean,
): string | null {
  if (modelHuman) return 'the model is the user choice';
  const ladder = input.ladders?.[route.adapter];
  if (!ladder || ladder.models.length < 2) return `${route.adapter} has no model rungs`;
  const base = stepDownBase(input, route, picked);
  if (lowerModel(ladder, base, route.modelPattern) === null)
    return `no rung below ${base ?? 'cli default'} inside ${route.modelPattern}`;
  return null;
}

/**
 * Ступень ниже на выбранном маршруте — после всех подъёмов и среза усилия. `null` — ниже под
 * шаблоном пусто (уровни уже опустили выбор): шаг ждёт окно.
 */
export function applyStepDown(
  input: TierInput,
  pick: TierPick,
  window: string | null,
  reasons: string[],
): { window: string; from: string | null; to: string } | null {
  const ladder = input.ladders?.[pick.route.adapter];
  const from = stepDownBase(input, pick.route, pick.model);
  const to = lowerModel(ladder, from, pick.route.modelPattern);
  if (to === null) return null;
  pick.model = to;
  pick.modelSource = 'window-step-down';
  if (!pick.effortHuman) {
    const top = topEffort(ladder);
    if (top !== null) {
      pick.effort = top;
      pick.effortSource = 'window-step-down';
    }
  }
  pick.applied = 'lowered';
  const name = window ?? 'unnamed';
  reasons.push(
    `window ${name} ≥99% with a long reset: ${from ?? 'cli default'}→${to} at ${pick.effort ?? 'cli default'}, same CLI and route`,
  );
  return { window: name, from, to };
}
