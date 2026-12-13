import type { JournalLine } from '@agentdeck/contracts/core/journal';
import type { StepFact } from './numbers.types.ts';

/**
 * Шаги журнала задачи для чисел прогона (P3) и сводки этапа 13 (P14). Суд ступени (`decision`
 * класса `tier`) находит свой шаг по `stepId`: в конверте строки (`routeStep`, перенос маршрута)
 * или в выходе (`journalWaitTier`). Строка без обоих (журналы до конверта) достаётся самому
 * позднему шагу без суда того же вида (`learnedKey.stepKind`). Решает первый суд шага: повтор
 * после ожидания окна или паузы наблюдателя пишет второй, и он шаг не переписывает; отказ
 * (`refused` — шаг ждёт маршрут) ступенью не считается вовсе.
 * Модель и усилие — первого сеанса шага (`session.started` несёт `stepId`): так их и запустили;
 * суд — запасной источник. Шаг без сеанса — шаг самого ядра (проверка, публикация).
 * Рука шага (`applied`: потолок, подъём или понижение) и откуда модель (`sources.model`) — только
 * из суда; поданная модель (`modelServed`) — из первого сеанса: CLI может подменить просьбу, и
 * руки сравнения выбора модели ключуются поданной.
 */

/** Выход суда так, как его пишет `tierDecisionBody` (economy/records.ts). */
interface TierOutput {
  refused?: boolean;
  stepId?: string;
  role?: string | null;
  model?: string | null;
  applied?: 'ceiling' | 'raised' | 'lowered';
  sources?: { model?: string } | null;
  effort?: string | null;
  cause?: { why?: string } | null;
  atCeiling?: boolean;
  promotion?: { rungs?: number } | null;
  learnedKey?: { stepKind?: string } | null;
}

/** Шаг суда без ссылки на него: самый поздний без суда того же вида, иначе самый поздний. */
function guessStep(awaiting: readonly StepFact[], kind: string | undefined): StepFact | undefined {
  for (let i = awaiting.length - 1; i >= 0; i -= 1)
    if (!kind || awaiting[i]!.kind === kind) return awaiting[i];
  return awaiting.at(-1);
}

function applyTier(fact: StepFact, out: TierOutput): void {
  if (out.role) fact.role = out.role;
  fact.model ??= out.model ?? null;
  fact.effort ??= out.effort ?? null;
  fact.applied = out.applied ?? null;
  fact.modelSource = out.sources?.model ?? null;
  if (out.cause)
    fact.escalation = { why: out.cause.why ?? 'unknown', atCeiling: out.atCeiling === true };
  fact.promotion = Math.max(0, out.promotion?.rungs ?? 0);
}

export function stepFactsOf(lines: readonly JournalLine[]): StepFact[] {
  const facts: StepFact[] = [];
  const byId = new Map<string, StepFact>();
  const awaiting: StepFact[] = [];
  for (const l of lines) {
    if (l.kind === 'step.started') {
      const d = (l as JournalLine<'step.started'>).data;
      const fact: StepFact = {
        stepId: d.stepId,
        unitId: d.unitId,
        kind: d.stepKind,
        round: d.round,
        outcome: null,
        startedAt: l.at,
        endedAt: null,
        role: d.stepKind,
        model: null,
        modelServed: null,
        modelSource: null,
        applied: null,
        effort: null,
        escalation: null,
        promotion: 0,
        sessions: 0,
      };
      facts.push(fact);
      byId.set(d.stepId, fact);
      awaiting.push(fact);
    } else if (l.kind === 'decision') {
      const d = (l as JournalLine<'decision'>).data;
      if (d.class !== 'tier') continue;
      const out = (d.output ?? null) as TierOutput | null;
      if (!out || out.refused) continue;
      const ref = l.stepId ?? out.stepId;
      const fact = ref ? byId.get(ref) : guessStep(awaiting, out.learnedKey?.stepKind);
      const at = fact ? awaiting.indexOf(fact) : -1;
      // Шаг уже рассужен (или чужой, не из этого журнала) — второй суд его не переписывает.
      if (!fact || at < 0) continue;
      awaiting.splice(at, 1);
      applyTier(fact, out);
    } else if (l.kind === 'session.started') {
      const d = (l as JournalLine<'session.started'>).data;
      const fact = byId.get(d.stepId);
      if (!fact) continue;
      fact.sessions += 1;
      if (fact.sessions > 1) continue;
      if (d.modelAsked) fact.model = d.modelAsked;
      fact.modelServed = d.modelServed ?? null;
      if (d.effort) fact.effort = d.effort;
    } else if (l.kind === 'step.ended') {
      const d = (l as JournalLine<'step.ended'>).data;
      const fact = byId.get(d.stepId);
      if (!fact || fact.outcome !== null) continue;
      fact.outcome = d.outcome;
      fact.endedAt = l.at;
    }
  }
  return facts;
}
