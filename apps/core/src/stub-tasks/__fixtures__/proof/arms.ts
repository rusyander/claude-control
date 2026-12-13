import type { JournalLine } from '@agentdeck/contracts/core/journal';
import { modelFactor } from '@agentdeck/pricing/pricing';
import { promptCost, RELATIVE_RATES } from '../../../economy/cost.ts';
import type { ArmName, ArmRow } from './arms.types.ts';
import type { StepFact } from './numbers.types.ts';
import { stepFactsOf } from './step-facts.ts';

/**
 * Числа прогона по рукам выбора модели (план эталона, N2). Рука единицы — `applied` суда её
 * первого авторского шага: ревьюер и план не понижаются никогда, их ступень о руке не говорит.
 * Шаги и суд — те же строки, что у чисел прогона (`step-facts.ts`); цена хода — та же формула,
 * что у `numbers.ts`, с тем же весом модели.
 */

/** Виды авторских шагов — роль `implement` (`economy/tier-ladder.ts`): только их понижает механика. */
const AUTHOR_KINDS: ReadonlySet<string> = new Set(['work', 'fix', 'custom', 'answer-reviewers']);
/** Порядок строк: сначала сравниваемая пара, потом прочее. */
const ARM_ORDER: readonly ArmName[] = ['lowered', 'ceiling', 'raised', 'unknown'];

const emptyRow = (arm: ArmName): ArmRow => ({
  arm,
  units: 0,
  firstPassTotal: 0,
  firstPassDone: 0,
  reviewBlocking: 0,
  reviewMajor: 0,
  relCost: 0,
  relCostW: 0,
  models: [],
});

/** Рука каждой единицы с авторским шагом; единица без автора (только план) в руки не входит. */
function unitArms(facts: readonly StepFact[]): Map<string, ArmName> {
  const arms = new Map<string, ArmName>();
  for (const f of facts) {
    if (!AUTHOR_KINDS.has(f.kind)) continue;
    const known = arms.get(f.unitId);
    if (known === undefined || known === 'unknown') arms.set(f.unitId, f.applied ?? 'unknown');
  }
  return arms;
}

export function armsOf(lines: readonly JournalLine[]): ArmRow[] {
  const facts = stepFactsOf(lines);
  const arms = unitArms(facts);
  const rows = new Map<ArmName, ArmRow>();
  const rowOf = (unitId: string | undefined): ArmRow | undefined => {
    const arm = unitId === undefined ? undefined : arms.get(unitId);
    if (arm === undefined) return undefined;
    let row = rows.get(arm);
    if (!row) rows.set(arm, (row = emptyRow(arm)));
    return row;
  };
  const models = new Map<ArmName, Set<string>>();
  for (const unitId of arms.keys()) rowOf(unitId)!.units += 1;

  const stepUnit = new Map<string, string>();
  const reviewSteps = new Set<string>();
  for (const f of facts) {
    stepUnit.set(f.stepId, f.unitId);
    if (f.kind === 'review') reviewSteps.add(f.stepId);
    if (!AUTHOR_KINDS.has(f.kind)) continue;
    const row = rowOf(f.unitId);
    if (!row) continue;
    const served = f.modelServed ?? f.model;
    if (served) (models.get(row.arm) ?? models.set(row.arm, new Set()).get(row.arm)!).add(served);
    // Первый проход — как у чисел прогона: пропущенный шаг не попытка, круг > 0 — переделка.
    if (f.round !== 0 || f.outcome === 'skipped') continue;
    row.firstPassTotal += 1;
    if (f.outcome === 'done') row.firstPassDone += 1;
  }

  const sessionStep = new Map<string, string>();
  // Повтор хода по messageId заменяет прежний (поток шлёт растущие итоги) — берётся последний.
  const usage = new Map<string, JournalLine<'turn.usage'>['data']>();
  for (const l of lines) {
    if (l.kind === 'session.started') {
      const d = (l as JournalLine<'session.started'>).data;
      sessionStep.set(d.sessionId, d.stepId);
    } else if (l.kind === 'turn.usage') {
      const d = (l as JournalLine<'turn.usage'>).data;
      usage.set(`${d.sessionId}|${d.messageId}`, d);
    } else if (l.kind === 'step.claimed') {
      const d = (l as JournalLine<'step.claimed'>).data;
      if (!reviewSteps.has(d.stepId)) continue;
      const row = rowOf(stepUnit.get(d.stepId));
      if (!row) continue;
      for (const finding of d.claim.findings ?? []) {
        if (finding.severity === 'blocking') row.reviewBlocking += 1;
        else if (finding.severity === 'major') row.reviewMajor += 1;
      }
    }
  }
  for (const u of usage.values()) {
    const step =
      sessionStep.get(u.sessionId) ??
      (u.parentSessionId ? sessionStep.get(u.parentSessionId) : undefined);
    const row = rowOf(step === undefined ? undefined : stepUnit.get(step));
    if (!row) continue;
    const rel = promptCost(u) + u.output * RELATIVE_RATES.output;
    row.relCost += rel;
    row.relCostW += modelFactor(u.model) * rel;
  }
  for (const [arm, set] of models) rows.get(arm)!.models = [...set].sort();
  return ARM_ORDER.flatMap((arm) => {
    const row = rows.get(arm);
    return row ? [row] : [];
  });
}
