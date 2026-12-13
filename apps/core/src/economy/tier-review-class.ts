import { canReview } from './capability/index.ts';
import { routeLabel } from './route-label.ts';
import { modelRank } from './tier-ladder.ts';
import { capabilityOn } from './tier-delegate.ts';
import { modelMatches } from './tier-started.ts';
import type { AllowedRoute, TierAuthor, TierInput, TierPick } from './tier.types.ts';

/**
 * Пол ревьюера по классу способности (этап 18, §3.6, P196). Ступени автора и ревьюера на одной
 * лестнице не сравнить, когда работу писал делегат (модель своего сервера на лестнице Claude не
 * стоит, ступень L5) или ревьюер на другом CLI, чем автор (второе ревью, автор на другом CLI) —
 * сравнивается класс: ревьюер не ниже автора. Ниже — ревьюер поднимается на самую низкую ступень
 * своей лестницы внутри шаблона маршрута, чей класс пускает автора; такой нет — отказ с причиной
 * (суд `next` пропускает по нему второе ревью, а не валит шаг). Правка человека побеждает с одним
 * предупреждением. Класс автора `unknown` — проходит любой ревьюер (P202); ревьюер `unknown` не
 * ревьюер вовсе (§3.2). Усилие между CLI не сравнивается (G6).
 */

const label = (r: AllowedRoute): string => `${r.adapter}/${routeLabel(r.route)}/${r.modelPattern}`;

/** Отказ пола класса: суд `tier` отдаёт его полем `reviewerClass`, второе ревью — пропуском. */
export interface ClassFloorRefusal {
  why: string;
  byClass: true;
}

/** Маршрут автора; не назван — вход CLI автора (его класс — факты поставщика), у делегата — неизвестен. */
function authorRouteOf(author: TierAuthor): AllowedRoute {
  const unknown: AllowedRoute['route'] = author.delegated
    ? { kind: 'local', id: '' }
    : { kind: 'cli-login', id: '' };
  return {
    adapter: author.adapter,
    route: author.route ?? unknown,
    modelPattern: author.model ?? '*',
  };
}

/** `null` — пол соблюдён (или поднят); иначе отказ. */
export function classReviewerFloor(
  input: TierInput,
  pick: TierPick,
  author: TierAuthor,
  reasons: string[],
): ClassFloorRefusal | null {
  const authorRoute = authorRouteOf(author);
  const wrote = capabilityOn(input, authorRoute, author.model);
  const now = capabilityOn(input, pick.route, pick.model);
  const delegated = author.delegated === true;
  const head = delegated
    ? `reviewer of delegated work: capability ${now} vs author ${wrote} (${label(authorRoute)}), effort not compared`
    : `reviewer on ${pick.route.adapter} vs author on ${author.adapter}: effort not compared across adapters; capability ${now} vs author ${wrote}`;
  if (canReview(now, wrote)) {
    reasons.push(head);
    return null;
  }
  if (pick.modelHuman) {
    const whose = delegated ? 'the delegated author' : 'the author';
    pick.warnings.push(`reviewer below ${whose} by user override: ${now} < ${wrote}`);
    return null;
  }
  const ladder = input.ladders?.[pick.route.adapter];
  const from = modelRank(ladder, pick.model) ?? -1;
  const raised = (ladder?.models ?? []).find(
    (m, i) =>
      i > from &&
      modelMatches(pick.route.modelPattern, m) &&
      canReview(capabilityOn(input, pick.route, m), wrote),
  );
  if (!raised) {
    const whose = delegated ? "the delegated author's" : "the author's";
    return {
      why: `reviewer cannot reach ${whose} capability ${wrote} on ${label(pick.route)} (reviewer ${now})`,
      byClass: true,
    };
  }
  reasons.push(`${head}; reviewer raised ${pick.model ?? 'cli default'} → ${raised}`);
  pick.model = raised;
  pick.modelSource = 'author';
  return null;
}
