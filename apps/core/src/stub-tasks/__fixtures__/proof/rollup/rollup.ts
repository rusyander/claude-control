import { judgeEcon, MIN_PAIRS } from '../../../../economy/econ/oracle.ts';
import { econSamplesOf } from './econ-samples.ts';
import { itemsOf } from './items.ts';
import { LEG_NAMES, legFactsOf, noiseOf } from './legs.ts';
import { MIN_N, round } from './metric.ts';
import type {
  EconOut,
  LegName,
  Legs,
  LoadedRun,
  Rollup,
  RollupInput,
  RunFacts,
} from './rollup.types.ts';
import { runFactsOf } from './run-facts.ts';

/**
 * Сводка P14: прогоны → таблица задач, s11 №1-11, оракул продолжения на журналах. Одинаковый
 * ввод — одинаковый вывод: порядок по задаче библиотеки, ни времени сборки, ни путей.
 */

/** Чего журналы оракулу не дают — называется, а не додумывается (задание P14). */
const ECON_GAPS = [
  'время хода — первая строка `turn.usage` сообщения (её пишет поток CLI), а не отметка транскрипта: простой между ходами точен до длины записи хода',
];

export function econOf(runs: readonly LoadedRun[]): EconOut {
  const journals = runs.flatMap((r) => [...(r.parent ? [r.parent] : []), ...r.children]);
  const { fixture, sessions } = econSamplesOf(journals);
  const v = judgeEcon(fixture);
  return {
    verdict: v.verdict,
    pairs: v.pairs,
    minPairs: MIN_PAIRS,
    agreement: round(v.agreement),
    groups: v.groups.map((g) => ({ ...g, p10: round(g.p10), p90: round(g.p90) })),
    learned: {
      orientationTurns: v.learned.orientationTurns,
      turnCostRatio: round(v.learned.turnCostRatio),
    },
    samples: { resumes: fixture.resumes.length, fresh: fixture.fresh.length, sessions },
    reasons: v.reasons,
    gaps:
      v.pairs < MIN_PAIRS
        ? [...ECON_GAPS, `образцов мало: ${v.pairs} пар < ${MIN_PAIRS}`]
        : ECON_GAPS,
  };
}

function taskRow(r: RunFacts): Record<string, string | number | boolean | null> {
  return {
    libraryId: r.libraryId,
    run: r.run,
    authorClass: r.authorClass,
    classifierClass: r.classifierClass,
    road: r.road,
    kind: r.kind,
    stop: r.stop,
    mechanical: r.mechanical,
    outcome: r.outcome,
    passed: r.passed,
    hidden: r.hidden,
    wallMs: r.wallMs,
    spentTokens: r.spentTokens,
    estimateTokens: r.estimateTokens,
    budgetTokens: r.budgetTokens,
    relCost: Math.round(r.relCost),
    relCostW: Math.round(r.relCostW),
    journals: r.journals,
    sessions: r.sessions,
    units: r.units,
    steps: r.steps.filter((s) => s.outcome !== 'skipped').length,
    skipped: r.steps.filter((s) => s.outcome === 'skipped').length,
    rework: r.rework,
    asks: Object.values(r.asks).reduce((s, v) => s + v, 0),
    interventions: r.interventions,
    agents: r.agents.spawned,
    unknownShare: r.spentTokens === 0 ? 0 : round(r.unknownTokens / r.spentTokens),
    maxParallel: r.maxParallel,
    counted: r.counted,
  };
}

/** Деревья кода прогонов, по возрастанию: прогоны одного дерева дают одну строку. */
const treeShasOf = (runs: readonly LoadedRun[]): string[] =>
  [
    ...new Set(runs.flatMap((r) => (r.run.provenance?.treeSha ? [r.run.provenance.treeSha] : []))),
  ].sort();

export function rollupOf(
  input: Omit<
    RollupInput,
    'runs' | 'treeShas' | 'legTreeShas' | 'uncounted' | 'legUncounted' | 'legReplaced'
  >,
  loaded: readonly LoadedRun[],
  legs: Legs = {},
  loadErrors: readonly string[] = [],
): Rollup {
  const facts = loaded.map(runFactsOf);
  const legFacts = legFactsOf(legs, loaded);
  // Прогон с непрочитанным журналом остаётся в таблице задач, но в n не идёт: задача из нулей
  // тянула бы доли и медианы, а с ней 19 честных прогонов дошли бы до «доказано».
  const counted = facts.filter((f) => f.counted);
  const treeShas = treeShasOf(loaded);
  // Нога может идти на другом дереве, чем база (один агент — на дереве с правкой харнесса): у каждой
  // своя строка, иначе «один код» у ног молча считался бы кодом базы.
  const legTreeShas: Partial<Record<LegName, string[]>> = {};
  for (const name of LEG_NAMES) {
    const runs = legs[name];
    if (runs) legTreeShas[name] = treeShasOf(runs);
  }
  return {
    version: 1,
    minN: MIN_N,
    input: {
      ...input,
      runs: facts.map((f) => ({ libraryId: f.libraryId, run: f.run })),
      treeShas,
      legTreeShas,
      uncounted: facts.length - counted.length,
      legUncounted: legFacts.uncounted,
      legReplaced: legs.legReplaced ?? {},
    },
    tasks: facts.map(taskRow),
    items: itemsOf(counted, legs, legFacts),
    noise: legFacts.noise ? noiseOf(counted, legFacts.noise) : null,
    econ: econOf(loaded.filter((_, i) => facts[i]!.counted)),
    errors: [
      ...loadErrors,
      ...facts.flatMap((f) => f.errors),
      ...legFacts.errors,
      ...(legs.local?.errors ?? []).map((e) => `нога P11: ${e}`),
    ],
  };
}
