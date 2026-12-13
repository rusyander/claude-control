import { ADDED_REQUIREMENT_REF } from '@agentdeck/contracts/core/model-tools';
import type { PlanHandoffRef } from '../../context/brief/index.ts';
import type { TaskFoldState } from '../../journal/reduce/reduce.types.ts';

/**
 * Передача плана исполнителю (D7) из свёртки: какой шаг плана описал работу этой единицы.
 *
 * - Единица из деления (`splitId`) — последний шаг `plan`/`split`, в заявлении которого есть кусок
 *   с её именем: его `handoff` и этот кусок.
 * - Единица без деления — последний шаг `plan`/`split` той же единицы с заявлением: только
 *   `handoff` (куска нет — план описывал всю единицу).
 *
 * Получают её шаги, которые делают работу (`work`, `fix`, `custom`): план, ревью и проверка
 * читают своё. «Последний» — по номеру строки заявления: повтор плана заменяет прежний.
 */

const PLAN_KINDS = new Set(['plan', 'split']);
export const PLAN_HANDOFF_KINDS: ReadonlySet<string> = new Set(['work', 'fix', 'custom']);
/** Сколько символов текста требования, добавленного сверкой того же вызова, называет ссылка. */
const ADDED_TEXT_CHARS = 80;

type Piece = NonNullable<PlanHandoffRef['piece']>;
type Claim = NonNullable<TaskFoldState['steps'][string]['claim']>['call'];

/**
 * Ссылки куска — как их называет секция требований (`R<n>`); `added:<n>` — текст требования,
 * которое добавила сверка того же вызова (id ядро ставит позже). Незнакомая ссылка — как есть.
 */
function refsOf(refs: readonly string[], state: TaskFoldState, call: Claim): string[] {
  const added = call.requirementsReview?.added ?? [];
  return refs.map((ref) => {
    const known = state.requirements[ref];
    if (known) return `R${known.ordinal}`;
    const m = ADDED_REQUIREMENT_REF.exec(ref);
    const text = m ? added[Number(m[1])]?.text : undefined;
    if (text === undefined) return ref;
    const short = [...text].slice(0, ADDED_TEXT_CHARS).join('');
    return `new "${short}${short.length < text.length ? '…' : ''}"`;
  });
}

export function planHandoffOf(state: TaskFoldState, unitId: string): PlanHandoffRef | null {
  const unit = state.units[unitId];
  if (!unit) return null;
  let best: { seq: number; ref: PlanHandoffRef } | null = null;
  for (const [stepId, step] of Object.entries(state.steps)) {
    const claim = step.claim;
    if (!claim || !PLAN_KINDS.has(step.stepKind)) continue;
    if (best && claim.seq <= best.seq) continue;
    const handoff = claim.call.handoff ?? null;
    if (unit.splitId !== null) {
      const found = (claim.call.units ?? []).find((u) => u.name === unit.name);
      if (!found) continue;
      const piece: Piece = {
        name: found.name,
        ...(found.role !== undefined ? { role: found.role } : {}),
        ...(found.check !== undefined ? { check: found.check } : {}),
        ...(found.acRefs !== undefined ? { acRefs: refsOf(found.acRefs, state, claim.call) } : {}),
        ...(found.inputs !== undefined ? { inputs: found.inputs } : {}),
        ...(found.spec !== undefined ? { spec: found.spec } : {}),
      };
      best = { seq: claim.seq, ref: { planStepId: stepId, handoff, piece } };
    } else if (step.unitId === unitId) {
      best = { seq: claim.seq, ref: { planStepId: stepId, handoff, piece: null } };
    }
  }
  return best?.ref ?? null;
}
