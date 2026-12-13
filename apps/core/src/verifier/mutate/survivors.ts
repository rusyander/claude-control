import type { DiffPlan } from './derive.ts';
import type { MutantResult } from './mutate.types.ts';

/**
 * Итог плана из диффа по мутантам, а не по строкам плана: мутант — строкой на каждый изменённый
 * тест, и убит, если его убил хоть один тест. Выжил — ни один не убил и хоть один прогнался с ним
 * зелёным. Красный без мутации — тест красный сам по себе. Мутант, которого `runPlan` не наложил
 * (строка встречается не ровно раз), не считается — и план, где не наложился ни один, не зелёный:
 * `killed` + `survived` = 0 значит «ступень не прогналась» (судит вызывающий).
 */
export interface DiffMutantsVerdict {
  killed: number;
  survived: { key: string; from: string; to: string; detail: string }[];
  baselineRed: { spec: string; detail: string }[];
  notApplied: number;
}

export function judgeDiffMutants(
  plan: DiffPlan,
  results: readonly MutantResult[],
): DiffMutantsVerdict {
  const out: DiffMutantsVerdict = { killed: 0, survived: [], baselineRed: [], notApplied: 0 };
  const redSpecs = new Set<string>();
  for (const r of results) {
    if (r.outcome !== 'baseline-red' || redSpecs.has(r.row.spec)) continue;
    redSpecs.add(r.row.spec);
    out.baselineRed.push({ spec: r.row.spec, detail: r.detail });
  }
  // Строки плана мутанта i — подряд, по строке на тест (`planFromAdded`); их `find` может быть шире
  // строки мутанта (строка с соседней), поэтому мутант узнаётся по своим строкам плана.
  const perMutant = plan.specs.length;
  for (const [i, m] of plan.mutants.entries()) {
    const edit = plan.rows[i * perMutant];
    const own = edit
      ? results.filter(
          (r) =>
            r.row.file === m.file && r.row.find === edit.find && r.row.replace === edit.replace,
        )
      : [];
    if (own.some((r) => r.outcome === 'killed')) out.killed += 1;
    else if (own.some((r) => r.outcome === 'survived')) {
      const first = own.find((r) => r.outcome === 'survived');
      out.survived.push({ key: m.key, from: m.from, to: m.to, detail: first?.detail ?? '' });
    } else if (own.every((r) => r.outcome === 'not-applied')) out.notApplied += 1;
  }
  return out;
}

/** Ни один мутант не наложился и красного без мутации нет: ступень не прогналась — не «зелёная». */
export function noneApplied(v: DiffMutantsVerdict): boolean {
  return v.killed + v.survived.length === 0 && v.baselineRed.length === 0;
}
