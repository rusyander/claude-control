import type { TaskFoldState } from '../../journal/reduce/reduce.types.ts';
import { canonicalJson, sha256Hex } from '../../platform/core-config/files.ts';
import { fusionDefId } from './derive.ts';
import type { FusionCandidates, FusionUnits } from './fusion.types.ts';
import { fusionPlannersOf } from './pool.ts';

/**
 * Кандидаты судьи (P229b): чистая функция свёртки — последняя попытка каждого слота. Сдал куски —
 * кандидат; провален, пропущен или кончился без кусков — неудача с причиной; ещё идёт или не начат
 * — в ожидании. Одна функция на бриф судьи, проверку его вердикта и строку `fusion.judged`, поэтому
 * они не расходятся; всё из журнала — перезапуск ядра ничего не теряет.
 */

/** Отпечаток плана кандидата: sha256 канонического JSON кусков (порядок массивов сохранён). */
export function planHashOf(units: FusionUnits): string {
  return sha256Hex(canonicalJson(units));
}

export function fusionCandidatesOf(state: TaskFoldState): FusionCandidates {
  const out: FusionCandidates = { proposed: [], failed: [], pending: [] };
  for (const planner of fusionPlannersOf(state)) {
    const defId = fusionDefId(planner.slot);
    let last: [string, TaskFoldState['steps'][string]] | null = null;
    for (const [id, s] of Object.entries(state.steps)) {
      // Попытка слота в куске деления — не кандидат судьи (кандидаты идут только до деления).
      if ((state.units[s.unitId]?.splitId ?? null) !== null) continue;
      if (s.stepDefId === defId && (!last || s.startedSeq > last[1].startedSeq)) last = [id, s];
    }
    if (!last) {
      out.pending.push(planner.slot);
      continue;
    }
    const [stepId, rec] = last;
    const base = { label: planner.label, slot: planner.slot, stepId };
    if (rec.state === 'done') {
      // План, который автор сам назвал неполным или заблокированным, судье не равен прочим: куски
      // решают только у сданного (`done`) плана; иначе слот — неудача с названным исходом.
      const said = rec.claim?.call.outcome;
      if (said !== undefined && said !== 'done') {
        out.failed.push({ ...base, reason: `the candidate said ${said}, not a finished plan` });
        continue;
      }
      const units = rec.claim?.call.units;
      if (!units || units.length === 0) {
        out.failed.push({ ...base, reason: 'the candidate ended without units' });
        continue;
      }
      let session: TaskFoldState['sessions'][string] | null = null;
      for (const sess of Object.values(state.sessions)) if (sess.stepId === stepId) session = sess;
      out.proposed.push({
        ...base,
        adapter: session?.adapter ?? planner.route.adapter,
        route: session?.route ?? planner.route.route,
        model: session?.modelServed ?? session?.modelAsked ?? null,
        planHash: planHashOf(units),
        units,
      });
      continue;
    }
    if (rec.state === 'failed' || rec.state === 'skipped') {
      out.failed.push({ ...base, reason: `${rec.state}: ${rec.reason ?? 'no reason'}` });
      continue;
    }
    out.pending.push(planner.slot);
  }
  return out;
}
