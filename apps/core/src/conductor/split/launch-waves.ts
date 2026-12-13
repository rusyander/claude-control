import type { SplitEdge } from '../split-check/index.ts';

/**
 * Волны запуска принятого деления для вопроса запуска (точка 10): единица идёт в волну на одну
 * дальше самой поздней из тех, после кого она стоит; без рёбер — первая волна. Порядок внутри
 * волны — топологический порядок решения. Настоящий прогон be-m-01 (этап 13): три независимые
 * единицы и интеграция после них вопрос показывал цепочкой «U1 → U2 → U3 → U4» — человек
 * одобрял не тот порядок, что ядро запустило.
 */
export function launchWaves(order: readonly string[], edges: readonly SplitEdge[]): string[][] {
  const level = new Map<string, number>();
  for (const name of order) {
    const before = edges.filter((e) => e.to === name).map((e) => (level.get(e.from) ?? 0) + 1);
    level.set(name, Math.max(0, ...before));
  }
  const waves: string[][] = [];
  for (const name of order) (waves[level.get(name) ?? 0] ??= []).push(name);
  return waves.filter((w) => w.length > 0);
}

/** Волны строкой: волна из нескольких единиц — через запятую с пометкой, волны — стрелкой. */
export function wavesText(waves: readonly string[][], parallel: string): string {
  return waves.map((w) => (w.length > 1 ? `${w.join(', ')} (${parallel})` : w[0])).join(' → ');
}
