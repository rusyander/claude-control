import type { LiveTask } from '../../journal/resume.ts';
import type { CrossFloor } from '../next/next.types.ts';
import { decideRouting, type RoutingEnv } from '../scenario/index.ts';
import type { RunEconomy } from './run.types.ts';

/**
 * Пол класса второго ревью (этап 18, P196) — порт суда `next`. Второе ревью, которого ещё не было,
 * судом `tier` с фактами шага загрузки (тот же вход, что на старте шага: набор, контур, автор,
 * исключённый CLI первого ревьюера): отказ с `reviewerClass` — ревьюер другого CLI не достаёт
 * класса автора, и суд формы пропускает шаг с этой причиной вместо провала шага. Прочие отказы
 * суда `tier` (окно, набор) порт не называет — их судит старт шага, как раньше.
 */
export function crossFloorOf(task: LiveTask, economy: RunEconomy): CrossFloor {
  let env: RoutingEnv | null = null;
  return (def, unitId) => {
    if (!def.crossOf) return null;
    env ??= economy.routingEnv?.(task) ?? {};
    // Пол — вопрос суду, а не шаг: снятие входа корпуса ему не отдаётся, иначе каждый проход `next`
    // писал бы в корпус строку без шага (F-142).
    const { capture: _capture, ...judge } = env;
    const { tier } = decideRouting(task.state, { stepId: null, unitId, def }, judge);
    return !tier.ok && tier.reviewerClass ? (tier.reasons[0] ?? null) : null;
  };
}
