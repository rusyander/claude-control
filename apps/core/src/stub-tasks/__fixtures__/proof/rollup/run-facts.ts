import type { JournalLine } from '@agentdeck/contracts/core/journal';
import { loadTask } from '../library/library.ts';
import { numbersOf } from '../numbers.ts';
import { stepFactsOf } from '../step-facts.ts';
import type { LoadedRun, RunFacts } from './rollup.types.ts';

/**
 * Факты одного прогона для сводки P14: журнал задачи и журналы её детей XL (работу XL делают
 * дети). Числа — `numbersOf` по каждому журналу, шаги — `stepFactsOf`; здесь только сложение и
 * то, чего в числах прогона нет: класс ядра, ответы на вопросы бюджета, ожидания мест, параллель.
 */

const bump = (rec: Record<string, number>, key: string, by = 1): void => {
  rec[key] = (rec[key] ?? 0) + by;
};

function classOf(lines: readonly JournalLine[]): string | null {
  let cls: string | null = null;
  for (const l of lines)
    if (l.kind === 'decision') {
      const d = (l as JournalLine<'decision'>).data;
      const out = d.output as { class?: unknown } | null;
      if (d.class === 'classify' && typeof out?.class === 'string') cls = out.class;
    }
  return cls;
}

/**
 * Самое большое число сеансов CLI, живших одновременно (все журналы): от `session.started` до
 * перехода сеанса в конечное состояние (`ended`/`lost`). Место распределителя занимает сеанс, не
 * шаг: шаг, ждущий места, уже начат, и по интервалам шагов одно место показывало параллель 3
 * (прогон с `sessionSlots: 1`, 29.11). Сеанс без конца (прогон снят) в счёт не идёт: когда он
 * кончился, журнал не знает, а открытым до конца прогона он завышал бы параллель.
 */
export function maxParallelOf(journals: readonly (readonly JournalLine[])[]): number {
  const started = new Map<string, number>();
  const edges: [number, number][] = [];
  for (const lines of journals)
    for (const l of lines) {
      if (l.kind === 'session.started') {
        started.set((l as JournalLine<'session.started'>).data.sessionId, l.at);
      } else if (l.kind === 'session.transition') {
        const d = (l as JournalLine<'session.transition'>).data;
        const from = started.get(d.sessionId);
        if (from === undefined || (d.to !== 'ended' && d.to !== 'lost')) continue;
        started.delete(d.sessionId);
        edges.push([from, 1]);
        edges.push([l.at, -1]);
      }
    }
  // Конец раньше начала в ту же миллисекунду: сеанс, сменивший другой, — не параллель.
  edges.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  let now = 0;
  let max = 0;
  for (const [, d] of edges) {
    now += d;
    max = Math.max(max, now);
  }
  return max;
}

interface Asked {
  source: string;
  at: number;
}

function launchTimes(lines: readonly JournalLine[]) {
  const created = lines.find((l) => l.kind === 'task.created')?.at ?? null;
  const asks = new Map<string, Asked>();
  let firstAsk: number | null = null;
  let firstAnswer: number | null = null;
  let launchAnswer: number | null = null;
  for (const l of lines) {
    if (l.kind === 'human.asked') {
      const d = (l as JournalLine<'human.asked'>).data;
      asks.set(d.askId, { source: d.source, at: l.at });
      firstAsk ??= l.at;
    } else if (l.kind === 'human.answered') {
      const d = (l as JournalLine<'human.answered'>).data;
      firstAnswer ??= l.at;
      if (asks.get(d.askId)?.source === 'launch') launchAnswer ??= l.at;
    }
  }
  const since = (t: number | null) => (created === null || t === null ? null : t - created);
  return { toAsk: since(firstAsk), toConfirm: since(launchAnswer ?? firstAnswer) };
}

function budgetAsksOf(lines: readonly JournalLine[], into: RunFacts['budgetAsks']): void {
  const ids = new Set<string>();
  for (const l of lines) {
    if (l.kind === 'human.asked') {
      const d = (l as JournalLine<'human.asked'>).data;
      if (d.source !== 'budget') continue;
      ids.add(d.askId);
      into.asked += 1;
    } else if (l.kind === 'human.answered') {
      const d = (l as JournalLine<'human.answered'>).data;
      if (ids.has(d.askId)) bump(into.answers, d.answer);
    }
  }
}

/**
 * Ожидания места: строка `schedule` с пустым `grant` открывает ожидание шага, строка с местом
 * его закрывает (`takeSeat` пишет её после каждого объявленного ожидания). Смена держателя
 * в том же ожидании — ещё одна строка, но не новое ожидание.
 */
function scheduleWaitsOf(lines: readonly JournalLine[]): number {
  const waiting = new Set<string>();
  let waits = 0;
  for (const l of lines) {
    if (l.kind !== 'decision') continue;
    const d = (l as JournalLine<'decision'>).data;
    if (d.class !== 'schedule') continue;
    const grant = (d.output as { grant?: unknown[] } | null)?.grant ?? [];
    const key = l.stepId ?? l.unitId ?? '-';
    if (grant.length > 0) waiting.delete(key);
    else if (!waiting.has(key)) {
      waiting.add(key);
      waits += 1;
    }
  }
  return waits;
}

function libraryMeta(id: string): { mechanical: boolean | null } {
  try {
    return { mechanical: loadTask(id).task.mechanical };
  } catch {
    return { mechanical: null };
  }
}

export function runFactsOf(loaded: LoadedRun): RunFacts {
  const { run } = loaded;
  const setupCmdIds = run.setupCmdIds ?? [];
  const parent = loaded.parent ?? [];
  const parentClass = classOf(parent);
  const journals = loaded.parent ? [parent, ...loaded.children] : [...loaded.children];
  const facts: RunFacts = {
    libraryId: run.libraryTask,
    run: loaded.name,
    road: run.road ?? null,
    kind: run.kind ?? null,
    stop: run.stop ?? null,
    authorClass: run.class ?? null,
    classifierClass: parentClass,
    mechanical: libraryMeta(run.libraryTask).mechanical,
    passed: typeof run.verdict?.passed === 'boolean' ? run.verdict.passed : null,
    hidden: typeof run.evaluation?.passed === 'boolean' ? run.evaluation.passed : null,
    outcome: 'open',
    wallMs: null,
    launchToAskMs: null,
    launchToConfirmMs: null,
    budgetTokens: run.budget?.tokens ?? null,
    // Бюджет библиотеки = 2 × оценка (library/README §Budget).
    estimateTokens: run.budget?.tokens ? run.budget.tokens / 2 : null,
    spentTokens: 0,
    relCost: 0,
    relCostW: 0,
    unknownTokens: 0,
    journals: journals.length,
    sessions: 0,
    units: 0,
    rework: 0,
    steps: [],
    asks: {},
    interventions: 0,
    agents: { spawned: 0, subagents: 0, background: 0 },
    budgetAsks: { asked: 0, answers: {} },
    scheduleWaits: 0,
    leases: 0,
    maxParallel: 0,
    signals: {},
    errors: [...loaded.errors],
    counted: loaded.parent !== null && loaded.errors.length === 0,
  };
  journals.forEach((lines, i) => {
    const n = numbersOf(lines, { setupCmdIds });
    if (i === 0 && loaded.parent) {
      facts.outcome = n.outcome;
      facts.wallMs = n.times.wallMs;
      const t = launchTimes(lines);
      facts.launchToAskMs = t.toAsk;
      facts.launchToConfirmMs = t.toConfirm;
    }
    facts.spentTokens += n.tokens.total.budget;
    facts.relCost += n.tokens.total.relCost;
    facts.relCostW += n.tokens.total.relCostW;
    facts.unknownTokens += n.unknownSpendShare * n.tokens.total.budget;
    facts.sessions += n.sessions;
    facts.units += n.units;
    facts.rework += n.rework;
    facts.interventions += n.interventions.count;
    for (const [k, v] of Object.entries(n.asks.bySource)) bump(facts.asks, k, v);
    facts.agents.spawned += n.agents.spawned;
    facts.agents.subagents += n.agents.subagents;
    facts.agents.background += n.agents.background;
    facts.scheduleWaits += scheduleWaitsOf(lines);
    const cls = classOf(lines) ?? parentClass;
    for (const s of stepFactsOf(lines)) facts.steps.push({ ...s, cls });
    budgetAsksOf(lines, facts.budgetAsks);
    for (const l of lines) {
      if (l.kind === 'lease.acquired') facts.leases += 1;
      else if (l.kind === 'signal') bump(facts.signals, (l as JournalLine<'signal'>).data.signal);
    }
  });
  facts.maxParallel = maxParallelOf(journals);
  return facts;
}
