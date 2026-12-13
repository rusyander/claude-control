import type { EstimateReply } from '@agentdeck/contracts/core/estimate';
import type { JournalLine } from '@agentdeck/contracts/core/journal';
import { fusionOf } from '@agentdeck/contracts/core/lead-resolve';
import { kindKeyOf } from '../../economy/learned/derive.ts';
import type { LearnedTable } from '../../economy/learned/learned.types.ts';
import type { TaskFoldState } from '../../journal/reduce/reduce.types.ts';
import type { LeadConfigRead } from '../classify/flow.ts';
import { FUSION_CANDIDATE_MINUTES, FUSION_CLASSES, fusionPinned } from '../fusion/derive.ts';
import { fusionPlannersOf, plannerLabel } from '../fusion/pool.ts';

type FusionReply = NonNullable<EstimateReply['lead']>['fusion'];

/** Маршрут без окна поставщика: локальный сервер моделей и заглушка — ноль токенов окна. */
const OFFLINE_KINDS: ReadonlySet<string> = new Set(['local', 'stub']);

/**
 * Последний вердикт судьи, за которым легло заявление его шага: строка `fusion.judged` без
 * `step.claimed` того же шага после неё недействительна (крах между ними).
 */
export function fusionVerdictOf(
  lines: readonly JournalLine[],
): NonNullable<NonNullable<FusionReply>['verdict']> | undefined {
  let verdict: JournalLine<'fusion.judged'>['data'] | undefined;
  for (let i = lines.length - 1; i >= 0 && verdict === undefined; i--) {
    const line = lines[i]!;
    if (line.kind !== 'fusion.judged') continue;
    const data = (line as JournalLine<'fusion.judged'>).data;
    const claimed = lines
      .slice(i + 1)
      .some((l) => l.kind === 'step.claimed' && l.stepId === data.judgeStepId);
    if (claimed) verdict = data;
  }
  if (!verdict) return undefined;
  return {
    verdict: verdict.verdict,
    picked: verdict.picked,
    from: [...verdict.from],
    reasons: [...verdict.reasons],
  };
}

/**
 * Строка слияния планов в ответе оценки (P229d): включено ли у задачи (закрепление при создании),
 * какие планировщики её набора, сколько лишних сеансов плана и во что они встанут — p90 токенов
 * шага плана проекта по выученному (`byKind`), локальные маршруты — ноль окна, без истории — не
 * оценено и названо. Потолок минут — слоты × срок кандидата. Вердикт судьи — в повторе ответа
 * после плана. Настройки нет и задача не закреплена — поля нет.
 */
export function fusionReplyOf(
  state: TaskFoldState,
  read: LeadConfigRead,
  lines: readonly JournalLine[] = [],
  learned: LearnedTable | null = null,
): FusionReply {
  const pinned = fusionPinned(state);
  const repoKey = state.created?.repos[0]?.repoKey ?? null;
  if (!pinned && fusionOf({ section: read.section, repoKey }).source === 'profile')
    return undefined;
  const planners = pinned ? fusionPlannersOf(state) : [];
  const stats =
    repoKey && learned
      ? learned.byKind[kindKeyOf({ project: repoKey, stepKind: 'plan' })]
      : undefined;
  const p90 = stats && stats.runs > 0 ? stats.p90Tokens : null;
  const offline: string[] = [];
  const unpriced: string[] = [];
  let tokens = 0;
  let priced = 0;
  for (const p of planners) {
    const label = plannerLabel(p.route);
    if (OFFLINE_KINDS.has(p.route.route.kind)) offline.push(label);
    else if (p90 === null) unpriced.push(label);
    else {
      tokens += p90;
      priced++;
    }
  }
  const verdict = pinned ? fusionVerdictOf(lines) : undefined;
  return {
    // Закреплённая задача без планировщиков в наборе слияния не идёт: «включено» было бы ложью (F-232).
    enabled: pinned && planners.length > 0,
    // Закреплённая задача без кандидатов отличается от «выключено у задачи»: панель в первом случае
    // говорит, что кандидатов не будет, а во втором молчит (F-101).
    pinned,
    planners: planners.map((p) => plannerLabel(p.route)),
    slots: planners.length,
    classes: [...FUSION_CLASSES],
    cost: {
      sessions: planners.length,
      tokens: priced > 0 || unpriced.length === 0 ? tokens : null,
      unpriced,
      offline,
      minutesMax: planners.length * FUSION_CANDIDATE_MINUTES,
    },
    ...(verdict ? { verdict } : {}),
  };
}
