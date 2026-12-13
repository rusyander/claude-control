import type { JournalDataV1, JournalLine } from '@agentdeck/contracts/core/journal';
import type { HandOffFold, TaskFoldState } from './reduce.types.ts';

/**
 * Свёртка видов журнала этапа 18 (P228): передача куска из сессии и её закрытие. Чистая, как
 * `reduce`: противоречие (второе закрытие, закрытие неизвестной передачи) — аномалия, запись не
 * трогается. `undefined` — вид не этого модуля.
 */

type Anomaly = (reason: string) => TaskFoldState;

/** Только собственный ключ: идентификатор вроде `constructor` не находит свойство прототипа. */
function handOffOf(state: TaskFoldState, id: string): HandOffFold | undefined {
  const all = state.handOffs;
  return all && Object.hasOwn(all, id) ? all[id] : undefined;
}

export function reduceStage18(
  state: TaskFoldState,
  line: JournalLine,
  anomaly: Anomaly,
): TaskFoldState | undefined {
  switch (line.kind) {
    case 'handoff.requested': {
      const d = line.data as JournalDataV1['handoff.requested'];
      if (handOffOf(state, d.handOffId)) return anomaly(`hand-off ${d.handOffId} requested twice`);
      const fold: HandOffFold = {
        parentStepId: d.parentStepId,
        unitId: d.unitId,
        defId: d.defId,
        what: d.what,
        paths: [...d.paths],
        check: d.check,
        seq: line.seq,
        settled: null,
      };
      return { ...state, handOffs: { ...state.handOffs, [d.handOffId]: fold } };
    }
    case 'handoff.settled': {
      const d = line.data as JournalDataV1['handoff.settled'];
      const open = handOffOf(state, d.handOffId);
      if (!open) return anomaly(`hand-off ${d.handOffId} settled but never requested`);
      if (open.settled) return anomaly(`hand-off ${d.handOffId} settled twice`);
      const settled = {
        outcome: d.outcome,
        childStepId: d.childStepId,
        reason: d.reason,
        seq: line.seq,
      };
      return { ...state, handOffs: { ...state.handOffs, [d.handOffId]: { ...open, settled } } };
    }
    default:
      return undefined;
  }
}
