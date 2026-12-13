import type { JournalLine } from '@agentdeck/contracts/core/journal';
import type { TaskFoldState } from '../../journal/reduce/reduce.types.ts';
import { unwrapNa } from './na-wrap.ts';

/** Отпуск требования единицей: номер строки решения и причина без обёртки подтверждения. */
export interface Release {
  seq: number;
  reason: string;
}
/** Отпуски единиц деления: единица → требование → последний отпуск. */
export type Releases = ReadonlyMap<string, ReadonlyMap<string, Release>>;

/**
 * Отпуски единиц деления: последний вердикт каждой единицы по требованию — из строк решения класса
 * `requirements` её шагов (вывод судьи по зоне), отпуск — вердикт `n/a`. Строка решения шага
 * единицы вне деления (шаг оценки до него) отпуском не считается: её n/a закрывает требование, как
 * закрывал. Вердикт позже другим словом (`covered`, `open`) отпуск снимает.
 */
export function releasesOf(state: TaskFoldState, lines: readonly JournalLine[]): Releases {
  const latest = new Map<string, Map<string, { verdict: string } & Release>>();
  for (const l of lines) {
    if (l.kind !== 'decision' || !l.stepId) continue;
    const d = l.data as JournalLine<'decision'>['data'];
    if (d.class !== 'requirements') continue;
    const unitId = state.steps[l.stepId]?.unitId;
    if (!unitId || (state.units[unitId]?.splitId ?? null) === null) continue;
    const rows =
      (d.output as { requirements?: { id: string; verdict: string; reason?: string }[] })
        .requirements ?? [];
    const mine = latest.get(unitId) ?? new Map();
    latest.set(unitId, mine);
    for (const r of rows)
      mine.set(r.id, {
        verdict: r.verdict,
        seq: l.seq,
        reason: unwrapNa(r.reason ?? '') ?? r.reason ?? '',
      });
  }
  const out = new Map<string, Map<string, Release>>();
  for (const [unitId, rows] of latest) {
    const released = new Map<string, Release>();
    for (const [id, r] of rows)
      if (r.verdict === 'n/a') released.set(id, { seq: r.seq, reason: r.reason });
    if (released.size > 0) out.set(unitId, released);
  }
  return out;
}
