import { join } from 'node:path';
import type { JournalLine } from '@agentdeck/contracts/core/journal';
import { modelFactor } from '@agentdeck/pricing/pricing';
import { budgetTokens, promptCost, RELATIVE_RATES, type UsageLike } from '../../../economy/cost.ts';
import { readJournalLines } from '../../../journal/read-lines.ts';
import type { RoleSteps, RunNumbers, TokenRow, TokenSums } from './numbers.types.ts';
import { stepFactsOf } from './step-facts.ts';

/**
 * Числа прогона по журналу задачи (этап 13, P3; схема — план §6). Лежит в ядре, а не в `tools/`,
 * чтобы тот же счёт шёл и в контейнере Linux, и в золотом наборе этапа 18: цена хода — та же
 * `economy/cost.ts`, которой ядро судит продолжение и бюджет.
 */

const UNKNOWN = 'unknown';

type CommandProof = JournalLine<'command.received'>['data']['proof'];
/**
 * Команда человека — доказанная им: одноразовый номер страницы, подпись устройства или пир
 * Telegram (`human/channel.ts`). Токен здесь не признак: панель на этой машине ходит токеном ядра.
 */
const byHuman = (p: CommandProof): boolean =>
  p.nonce === 'valid' || p.signature === 'valid' || p.peer === 'telegram';

export interface NumbersOptions {
  /** Команды подготовки харнесса (маршрут и модель стенда, остановка): не вмешательство. */
  setupCmdIds?: readonly string[];
}

const emptySums = (): TokenSums => ({
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  cacheWrite1h: 0,
  budget: 0,
  relCost: 0,
  relCostW: 0,
  turns: 0,
});

function add(into: TokenSums, u: UsageLike, model: string | null | undefined): void {
  into.input += u.input;
  into.output += u.output;
  into.cacheRead += u.cacheRead;
  into.cacheWrite += u.cacheWrite;
  into.cacheWrite1h += u.cacheWrite1h;
  into.budget += budgetTokens(u);
  const rel = promptCost(u) + u.output * RELATIVE_RATES.output;
  into.relCost += rel;
  // Та же цена с весом модели (`@agentdeck/pricing` `modelFactor`): без него ход Sonnet стоил бы
  // столько же, сколько ход Opus, и рука с пониженной моделью не показала бы экономии.
  into.relCostW += modelFactor(model) * rel;
  into.turns += 1;
}

const bump = (rec: Record<string, number>, key: string): void => {
  rec[key] = (rec[key] ?? 0) + 1;
};

function of<K extends JournalLine['kind']>(lines: readonly JournalLine[], kind: K) {
  return lines.filter((l): l is JournalLine<K> => l.kind === kind);
}

/** Числа по строкам журнала (порядок — как в файле). */
export function numbersOf(lines: readonly JournalLine[], opts: NumbersOptions = {}): RunNumbers {
  const setup = new Set(opts.setupCmdIds ?? []);
  const stepRole = new Map<string, string>();
  const sessionOf = new Map<string, { role: string; adapter: string }>();
  const steps: Record<string, RoleSteps> = {};
  let rework = 0;
  // Шаги — те же строки, что у сводки этапа (`step-facts.ts`): вид шага, круг, первый исход.
  // Пропущенный шаг (профиль, нет нитей, ревью чистое) — не попытка: ни первый круг, ни переделка.
  for (const s of stepFactsOf(lines)) {
    stepRole.set(s.stepId, s.kind);
    const r = (steps[s.kind] ??= {
      steps: 0,
      skipped: 0,
      firstPassTotal: 0,
      firstPassDone: 0,
      maxRound: 0,
    });
    r.steps += 1;
    if (s.outcome === 'skipped') {
      // Круг, на котором шаг только пропустили, переделкой не был — и в maxRound не идёт.
      r.skipped += 1;
      continue;
    }
    r.maxRound = Math.max(r.maxRound, s.round);
    if (s.round === 0) {
      r.firstPassTotal += 1;
      if (s.outcome === 'done') r.firstPassDone += 1;
    } else rework += 1;
  }
  for (const l of of(lines, 'session.started')) {
    sessionOf.set(l.data.sessionId, {
      role: stepRole.get(l.data.stepId) ?? UNKNOWN,
      adapter: l.data.adapter,
    });
  }

  // Повтор хода по messageId заменяет прежний (поток шлёт растущие итоги) — берётся последний.
  const usage = new Map<string, JournalLine<'turn.usage'>['data']>();
  for (const l of of(lines, 'turn.usage'))
    usage.set(`${l.data.sessionId}|${l.data.messageId}`, l.data);
  const total = emptySums();
  const rows = new Map<string, TokenRow>();
  let unknownBudget = 0;
  for (const u of usage.values()) {
    const s =
      sessionOf.get(u.sessionId) ??
      (u.parentSessionId ? sessionOf.get(u.parentSessionId) : undefined);
    const role = s?.role ?? UNKNOWN;
    const adapter = s?.adapter ?? UNKNOWN;
    const key = `${role}|${adapter}|${u.model}`;
    const row = rows.get(key) ?? { role, adapter, model: u.model, ...emptySums() };
    add(row, u, u.model);
    rows.set(key, row);
    add(total, u, u.model);
    if (!s) unknownBudget += budgetTokens(u);
  }

  const asks: RunNumbers['asks'] = { total: 0, bySource: {} };
  for (const l of of(lines, 'human.asked')) {
    asks.total += 1;
    bump(asks.bySource, l.data.source);
  }
  const interventions: RunNumbers['interventions'] = { count: 0, kinds: {} };
  // Ответ человека пишется и командой (`answer`, `approve-split` на вопрос запуска), и строкой
  // `human.answered` с тем же cmdId: одно вмешательство, счёт — по ответу (s13 dry F4).
  const answeredBy = new Set(
    of(lines, 'human.answered').flatMap((l) => (l.cmdId === undefined ? [] : [l.cmdId])),
  );
  for (const l of lines) {
    if (l.kind === 'human.answered') {
      interventions.count += 1;
      bump(interventions.kinds, 'answer');
    } else if (l.kind === 'command.received') {
      const c = (l as JournalLine<'command.received'>).data;
      if (!byHuman(c.proof) || (l.cmdId !== undefined && setup.has(l.cmdId))) continue;
      if (l.cmdId !== undefined && answeredBy.has(l.cmdId)) continue;
      interventions.count += 1;
      bump(interventions.kinds, c.kind);
    }
  }
  const agents: RunNumbers['agents'] = { spawned: 0, subagents: 0, background: 0 };
  for (const l of of(lines, 'agent.spawned')) {
    agents.spawned += 1;
    if (l.data.kind === 'subagent') agents.subagents += 1;
    if (l.data.background) agents.background += 1;
  }
  const decisions: Record<string, number> = {};
  for (const l of of(lines, 'decision')) bump(decisions, l.data.class);

  const created = lines.find((l) => l.kind === 'task.created');
  const ended = of(lines, 'task.ended').at(-1);
  const firstAnswer = lines.find((l) => l.kind === 'human.answered');
  const firstEdit = of(lines, 'tool.event').find((l) => l.data.effectClass === 'edit');
  const createdAt = created?.at ?? null;
  const endedAt = ended?.at ?? null;
  return {
    version: 1,
    outcome: ended?.data.outcome ?? 'open',
    times: {
      createdAt,
      firstAnswerAt: firstAnswer?.at ?? null,
      firstEditAt: firstEdit?.at ?? null,
      endedAt,
      wallMs: createdAt !== null && endedAt !== null ? endedAt - createdAt : null,
    },
    tokens: {
      total,
      rows: [...rows.values()].sort((a, b) => b.budget - a.budget || a.role.localeCompare(b.role)),
    },
    unknownSpendShare: total.budget === 0 ? 0 : unknownBudget / total.budget,
    sessions: sessionOf.size,
    units: of(lines, 'unit.created').length,
    steps,
    rework,
    asks,
    interventions,
    agents,
    decisions,
  };
}

/**
 * Числа по каталогу прогона: харнесс копирует туда папку задачи ядра (`task/`), журнал читается
 * тем же читателем, что у ядра — цепочка хешей проверена, порванный хвост пропущен.
 */
export function numbersOfRunDir(
  runDir: string,
  taskId: string,
  opts: NumbersOptions = {},
): RunNumbers {
  return numbersOf(readJournalLines(join(runDir, 'task'), taskId).lines, opts);
}
