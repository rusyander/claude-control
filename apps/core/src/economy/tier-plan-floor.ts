import { effortRank, modelRank } from './tier-ladder.ts';
import { modelMatches } from './tier-started.ts';
import type {
  AllowedRoute,
  TierInput,
  TierLadder,
  TierPick,
  TierPlanFloorOutcome,
} from './tier.types.ts';

/**
 * Пол шага плана (P213, D4): шаг роли `plan` задачи с закреплённым полом идёт не ниже модели пола
 * выбранного переходника (`ladder.planFloor[choice]`) и на усилии пола (высшее, которое ядро
 * выбирает само, никогда `max`). Модель пола выше `autoCeiling` допустима: потолок задачи для
 * плана поднимается до пола, а эскалация и обучение по-прежнему упираются в потолок автоматики —
 * сами выше не идут, но и пол не роняют. Модель, которую назвал человек (правка или строка роли),
 * главнее — с одним предупреждением; усилие правки — так же. Усилие строки роли — не выбор
 * человека: «Экономно» держит пол.
 */

/** Модель пола переходника по выбору; `null` — пола нет или ступеней у CLI нет. */
export function floorModelOf(input: TierInput, adapter: string): string | null {
  const choice = input.planFloor?.choice;
  if (choice === undefined) return null;
  return input.ladders?.[adapter]?.planFloor?.[choice] ?? null;
}

/**
 * Потолок задачи для шага плана: выше из потолка задачи и модели пола; потолка нет — модель пола.
 * Без пола — как есть. Причина — только когда пол поднял потолок.
 */
export function liftCeiling(
  input: TierInput,
  adapter: string,
  base: { ceiling: string | null; reason?: string },
): { ceiling: string | null; reason?: string } {
  const floor = floorModelOf(input, adapter);
  if (floor === null) return base;
  const ladder = input.ladders?.[adapter];
  const have = modelRank(ladder, base.ceiling);
  const want = modelRank(ladder, floor);
  if (base.ceiling !== null && (want === null || (have !== null && have >= want))) return base;
  const lift = `plan floor ${input.planFloor?.choice}: task ceiling ${base.ceiling ?? 'none'} → ${floor} on ${adapter}`;
  return { ceiling: floor, reason: base.reason ? `${base.reason}; ${lift}` : lift };
}

/** Пускает ли шаблон маршрута модель пола своего переходника. */
export function admitsFloor(input: TierInput, route: AllowedRoute): boolean {
  const floor = floorModelOf(input, route.adapter);
  return floor !== null && modelMatches(route.modelPattern, floor);
}

/** Сильнейшая ступень от пола вниз, выше ранга `above`, которую пускает шаблон; нет — `null`. */
function admittedRung(
  ladder: TierLadder,
  floorRank: number,
  above: number,
  pattern: string,
): string | null {
  for (let i = floorRank; i > above; i -= 1) {
    const name = ladder.models[i] as string;
    if (modelMatches(pattern, name)) return name;
  }
  return null;
}

const label = (model: string | null): string => model ?? 'cli default';

/**
 * Пол поверх выбора после подъёмов (до ревьюера и среза `max`); нет пола — `undefined`.
 * `unlifted` — модель выбора без подъёма потолка полом, когда модель дал поднятый потолок
 * (`modelSource` `plan-floor`): «было» в решении — она, а сдвиг модели — заслуга пола.
 */
export function applyPlanFloor(
  input: TierInput,
  pick: TierPick,
  reasons: string[],
  unlifted?: string | null,
): TierPlanFloorOutcome | undefined {
  const choice = input.planFloor?.choice;
  const ladder = input.ladders?.[pick.route.adapter];
  const facts = ladder?.planFloor;
  if (choice === undefined || !ladder || !facts) return undefined;
  const floor = facts[choice];
  const viaCeiling = unlifted !== undefined && unlifted !== pick.model;
  const from = { model: viaCeiling ? unlifted : pick.model, effort: pick.effort };
  const out: TierPlanFloorOutcome = {
    choice,
    floor,
    effort: facts.effort,
    from,
    lifted: viaCeiling,
  };
  const pattern = pick.route.modelPattern;
  const floorRank = modelRank(ladder, floor);
  if (floor !== null && floorRank !== null) {
    const rank = modelRank(ladder, pick.model);
    const below = rank === null || rank < floorRank;
    if (below && pick.modelHuman) {
      out.humanBelow = `${pick.modelSource}: ${label(pick.model)}`;
      pick.warnings.push(
        `plan below the floor ${floor} by ${pick.modelSource}: ${label(pick.model)}`,
      );
    } else if (below) {
      const to = admittedRung(ladder, floorRank, rank ?? -1, pattern);
      if (to !== floor)
        out.unavailable =
          to === null
            ? `${floor} and every rung down to ${label(pick.model)} are outside ${pattern}: ${label(pick.model)} kept`
            : `${floor} is outside ${pattern}: ${to} is the strongest rung the route admits`;
      if (to !== null) {
        pick.model = to;
        pick.modelSource = 'plan-floor';
        out.lifted = true;
      }
    }
  }
  const want = effortRank(ladder, facts.effort);
  const have = effortRank(ladder, pick.effort);
  if (facts.effort !== null && want !== null && (have === null || have < want)) {
    if (pick.effortHuman) {
      out.humanBelow = [out.humanBelow, `effort ${pick.effortSource}: ${label(pick.effort)}`]
        .filter(Boolean)
        .join('; ');
      pick.warnings.push(
        `plan below the floor effort ${facts.effort} by ${pick.effortSource}: ${label(pick.effort)}`,
      );
    } else {
      pick.effort = facts.effort;
      pick.effortSource = 'plan-floor';
      out.lifted = true;
    }
  }
  if (out.lifted) {
    pick.applied = 'raised';
    reasons.push(
      `plan floor ${choice}: model ${label(from.model)}→${label(pick.model)}, effort ${label(from.effort)}→${label(pick.effort)} on ${pick.route.adapter} (task ceiling ${input.ceiling ?? 'none'})`,
    );
  }
  if (out.unavailable) reasons.push(`plan floor ${choice} unavailable: ${out.unavailable}`);
  return out;
}
