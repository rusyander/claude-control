import type { LimitFact, StepClass, WindowDecision } from '@agentdeck/contracts/core/economy';
import type { LimitKind } from '@agentdeck/contracts/core/routes';

/**
 * `economy/window` — ЕДИНСТВЕННЫЙ судья окна (03 §Economy, 11 §Economy, R:S2-08a, P19, P115).
 * Таблица «вид предела × класс шага»:
 *
 * | вердикт   | когда                                         | ждут                          |
 * |-----------|-----------------------------------------------|-------------------------------|
 * | open      | фактов нет / доля < 99 % / сброс прошёл         | никто                         |
 * | warn      | CLI предупредил, доля < 99 %                     | никто (P19)                   |
 * | held      | доля ≥ 99 % (window, rate, budget, slot)         | work, review, background      |
 * |  ↳ long   | окно подписки, сброс дальше 5 ч или неизвестен   | никто: ступень модели ниже    |
 * |           | (`stepDown`, P214)                              | на том же CLI и маршруте      |
 * | refused   | настоящий отказ (window, rate 429, slot занят)   | все сессии маршрута до сброса |
 * | exhausted | отказ бюджета (402)                              | все сессии; снимает человек   |
 * | offline   | сеть до маршрута (P116, вердикт ставит проводка) | все сессии маршрута           |
 *
 * `fix`, `final-gate`, `publish` не ОТКЛАДЫВАЮТСЯ никогда (`defer` их не несёт): тесное окно
 * не мешает доделать начатое. Отказ — другое: маршрут не обслуживает, сессия `fix` на нём
 * ждёт сброса (держит только сессии ЭТОГО маршрута — остальные маршруты идут, P115);
 * `final-gate` и `publish` модели не зовут и окна не ждут вовсе.
 */

/** Порог отложения (03:157): с этой доли окна новые work/review/background на маршруте ждут. */
export const DEFER_AT_PCT = 99;

/**
 * Длинное окно (P214): сброс дальше этого — ждать его дольше рабочего дня, поэтому шаг на 99 %
 * такого окна идёт ступенью модели ниже, а не ждёт. Ровно 5 ч — ещё короткое.
 */
export const LONG_WINDOW_MS = 5 * 60 * 60 * 1000;

/** Наблюдение окна от CLI — только поля, которые судья читает (форма `AdapterEvent` `window`). */
export interface WindowEventFact {
  usedPct: number | null;
  resetAt: number | null;
  refusal: boolean;
  window: string | null;
  windows?: Record<string, { usedPct: number; resetAt: number | null }>;
}

/**
 * Какое окно описывает факт (P214): CLI шлёт долю самого тесного окна, но короткое окно на 99 %
 * (сброс ≤ 5 ч) держит шаг, даже когда длинное теснее, — иначе шаг ушёл бы ступенью ниже в окно,
 * которое вот-вот откажет. Поэтому при окнах с долей и без отказа короткое на 99 % и выше
 * побеждает (самое раннее по сбросу); иначе — собственные поля события.
 */
export function windowFactOf(
  event: WindowEventFact,
  now: number,
): { usedPct: number | null; resetAt: number | null; window: string | null } {
  const own = { usedPct: event.usedPct, resetAt: event.resetAt, window: event.window };
  if (event.refusal || !event.windows) return own;
  let best: { usedPct: number; resetAt: number; window: string } | null = null;
  for (const [name, w] of Object.entries(event.windows)) {
    if (w.usedPct < DEFER_AT_PCT || w.resetAt === null || w.resetAt - now > LONG_WINDOW_MS)
      continue;
    if (!best || w.resetAt < best.resetAt)
      best = { usedPct: w.usedPct, resetAt: w.resetAt, window: name };
  }
  return best ?? own;
}

/** Окно подписки, чей сброс дальше 5 ч или неизвестен. */
const isLong = (limitKind: LimitKind, fact: LimitFact, now: number): boolean =>
  limitKind === 'window' && (fact.resetAt === null || fact.resetAt - now > LONG_WINDOW_MS);

/** Что откладывает тесное окно; фикс, финальные ворота и публикация — никогда. */
export const DEFERRABLE: readonly StepClass[] = ['work', 'review', 'background'];

/** Классы, у которых есть сессия модели на маршруте (отказ держит их). */
const SESSION_CLASSES: readonly StepClass[] = ['work', 'review', 'background', 'fix'];

/** Последний факт пары «маршрут × вид»: новый факт (в том числе снятие отказа) заменяет старый. */
function latest(
  facts: readonly LimitFact[],
  routeId: string,
  limitKind: LimitKind,
): LimitFact | undefined {
  let best: LimitFact | undefined;
  for (const f of facts) {
    if (f.routeId !== routeId || f.limitKind !== limitKind) continue;
    if (!best || f.at >= best.at) best = f;
  }
  return best;
}

const decision = (
  routeId: string,
  limitKind: LimitKind,
  verdict: WindowDecision['verdict'],
  defer: readonly StepClass[],
  resumeAt: number | null,
  reasons: string[],
): WindowDecision => ({ routeId, limitKind, verdict, defer: [...defer], resumeAt, reasons });

/**
 * Вердикт одной пары «маршрут × вид предела» на момент `now`. Сброс прошёл — пара снова
 * открыта (P19 «reset resumes»); исчерпание бюджета сбросом не снимается — только новым фактом
 * (`clear-exhausted`, P122).
 */
export function decideWindow(
  facts: readonly LimitFact[],
  routeId: string,
  limitKind: LimitKind,
  now: number,
): WindowDecision {
  const fact = latest(facts, routeId, limitKind);
  if (!fact) return decision(routeId, limitKind, 'open', [], null, ['no-fact']);
  const pct = fact.usedPct === null ? '' : ` ${fact.usedPct}%`;
  const why = `${fact.source}${pct}`;
  if (limitKind === 'budget' && fact.refusal)
    return decision(routeId, limitKind, 'exhausted', DEFERRABLE, null, [
      `${why}: exhausted, cleared only by the human`,
    ]);
  if (fact.resetAt !== null && now >= fact.resetAt)
    return decision(routeId, limitKind, 'open', [], null, [`${why}: reset passed`]);
  if (fact.refusal)
    return decision(routeId, limitKind, 'refused', DEFERRABLE, fact.resetAt, [`${why}: refused`]);
  if (fact.usedPct !== null && fact.usedPct >= DEFER_AT_PCT) {
    if (isLong(limitKind, fact, now))
      return {
        ...decision(routeId, limitKind, 'held', DEFERRABLE, fact.resetAt, [
          `${why}: at or above ${DEFER_AT_PCT}% of a long window (${fact.window ?? 'unnamed'}, reset in >5h or unknown): next rung of the same CLI`,
        ]),
        stepDown: true,
        window: fact.window ?? null,
      };
    return decision(routeId, limitKind, 'held', DEFERRABLE, fact.resetAt, [
      `${why}: at or above ${DEFER_AT_PCT}%`,
    ]);
  }
  if (fact.warning)
    return decision(routeId, limitKind, 'warn', [], null, [`${why}: warning holds nothing`]);
  return decision(routeId, limitKind, 'open', [], null, [why]);
}

/** Вердикты маршрута по каждому виду предела, о котором есть факт. */
export function decideRoute(
  facts: readonly LimitFact[],
  routeId: string,
  now: number,
): WindowDecision[] {
  const kinds = new Set(facts.filter((f) => f.routeId === routeId).map((f) => f.limitKind));
  return [...kinds].sort().map((kind) => decideWindow(facts, routeId, kind, now));
}

/** Ждёт ли шаг класса `cls` на маршруте с этим вердиктом (одна пара «маршрут × вид»). */
export function waitsOn(d: WindowDecision, cls: StepClass): boolean {
  switch (d.verdict) {
    case 'refused':
    case 'exhausted':
    case 'offline':
      return SESSION_CLASSES.includes(cls);
    case 'held':
      return d.defer.includes(cls);
    default:
      return false;
  }
}

/**
 * Ждёт ли шаг на маршруте по всем видам предела и до когда: `resumeAt` — самый поздний сброс
 * держащих пар; `null` при `wait` — сброса нет (исчерпание, сеть, слот): ждать факта.
 */
export function routeWait(
  decisions: readonly WindowDecision[],
  cls: StepClass,
  opts?: { stepDown?: boolean },
): { wait: boolean; resumeAt: number | null; by: WindowDecision[] } {
  // Шаг уже назначен ступенью ниже (P214): длинное окно на 99 % его не держит.
  const by = decisions.filter((d) => waitsOn(d, cls) && !(opts?.stepDown && d.stepDown));
  if (by.length === 0) return { wait: false, resumeAt: null, by };
  const open = by.some((d) => d.resumeAt === null);
  const resumeAt = open ? null : Math.max(...by.map((d) => d.resumeAt as number));
  return { wait: true, resumeAt, by };
}
