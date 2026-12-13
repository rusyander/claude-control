import { claudeRunFacts } from '@agentdeck/providers/claude';
import { tierLadderOf } from '@agentdeck/providers/ladder';
import type { LimitFact } from '@agentdeck/contracts/core/economy';
import type { JournalDataV1 } from '@agentdeck/contracts/core/journal';
import type { LeadSection } from '@agentdeck/contracts/core/lead';
import type { Scenario } from '@agentdeck/contracts/core/scenario';
import { describe, expect, it } from 'vitest';
import { createRunEconomy } from '../../bootstrap/economy-wiring/continuation.ts';
import type { TierLadder } from '../../economy/tier.types.ts';
import { WindowBook, windowFactOf } from '../../economy/window/index.ts';
import { readJournalLines } from '../../journal/read-lines.ts';
import { presetStep } from '../scenario/presets.ts';
import { ROUTE, stand, type Script, type Stand } from './__fixtures__/run-harness.ts';

/**
 * Длинное окно на 99 % (P214, D5) на настоящем цикле дирижёра: свёртка, суд `tier` (`routeStep`),
 * настоящая книга окон и порт экономики загрузки (`createRunEconomy`), лестница Claude из фактов
 * запуска. Окно со сбросом через дни не держит шаг до сброса — шаг идёт ступенью ниже на том же
 * CLI и маршруте; короткое окно на 99 %, модель человека и CLI без ступеней по-прежнему ждут.
 */

const LADDERS: Readonly<Record<string, TierLadder>> = {
  claude: tierLadderOf(claudeRunFacts) as TierLadder,
};

const CODEX: JournalDataV1['task.created']['allowedRoutes'][number] = {
  adapter: 'codex',
  route: { kind: 'stub', id: 'stub-codex' },
  modelPattern: '*',
};

/** Часы суда окна (книга судит по ним, не по часам стенда). */
const T = 1_000_000;
const H = 3_600_000;

const SCENARIO: Scenario = {
  id: 'window-step-down',
  version: 1,
  title: 't',
  steps: [
    presetStep('first', 'work', 'Работа 1', []),
    presetStep('second', 'work', 'Работа 2', ['first']),
  ],
};

const PLAN: Scenario = {
  id: 'window-step-down-plan',
  version: 1,
  title: 't',
  steps: [presetStep('plan', 'plan', 'План', [])],
};

const seven = (routeId: string, usedPct = 99.5): LimitFact => ({
  routeId,
  limitKind: 'window',
  usedPct,
  resetAt: T + 72 * H,
  refusal: false,
  source: 'cli-event',
  at: T,
  window: 'seven_day',
});

interface TierLine {
  output: Record<string, unknown>;
  reasons: string[];
  stepId?: string;
}

const tiers = (s: Stand): TierLine[] =>
  readJournalLines(s.dir, s.taskId)
    .lines.filter((l) => l.kind === 'decision' && (l.data as { class: string }).class === 'tier')
    .map((l) => ({
      ...(l.data as unknown as TierLine),
      ...(l.stepId ? { stepId: l.stepId } : {}),
    }));

const stepOf = (s: Stand, defId: string): string | undefined =>
  Object.entries(s.task.state.steps).find(([, r]) => r.stepDefId === defId)?.[0];

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

function economy(book: WindowBook, leadSection?: LeadSection) {
  return createRunEconomy({
    windows: book,
    now: () => T,
    ladders: LADDERS,
    facts: { leadSection: () => leadSection },
    recheckMs: 10,
  });
}

/**
 * Первая работа идёт на маршруте (задача начата), затем окно маршрута получает факт `observe`,
 * первая работа заявляет готово — суд второй решает при новом окне.
 */
async function startedThen(
  observe: (book: WindowBook) => void,
  script: Script & { leadSection?: LeadSection } = {},
): Promise<{ s: Stand; book: WindowBook }> {
  const book = new WindowBook();
  const { leadSection, ...rest } = script;
  const s = await stand(SCENARIO, {
    model: { 'first:0': 'hold', 'second:0': 'hold' },
    economy: economy(book, leadSection),
    journalSessions: true,
    ...rest,
  });
  await s.until(() => s.port.sessions.size === 1);
  observe(book);
  s.port.act(stepOf(s, 'first')!, 'claim');
  await s.until(() => stepOf(s, 'second') !== undefined);
  return { s, book };
}

describe('long window at 99 percent steps down a rung (P214)', () => {
  it('started task, seven_day 99.5 percent with a reset in 3 days: the next step runs on sonnet·xhigh, same route, tier line with the reason', async () => {
    const { s } = await startedThen((book) => book.observe(seven(ROUTE.route.id)));
    await s.until(() => s.port.opened.length === 2, 2_000);
    const second = stepOf(s, 'second')!;
    const tier = s.port.opened[1]!.routing?.tier;
    expect(tier?.ok && tier.route).toEqual(ROUTE.route);
    const line = tiers(s).find((t) => t.stepId === second)!;
    expect(line.output).toMatchObject({
      adapter: 'claude',
      model: 'sonnet',
      effort: 'xhigh',
      applied: 'lowered',
      sources: { model: 'window-step-down', effort: 'window-step-down' },
      stepDown: { window: 'seven_day', from: 'opus', to: 'sonnet' },
      started: true,
    });
    expect(line.reasons).toContain(
      'window seven_day ≥99% with a long reset: opus→sonnet at xhigh, same CLI and route',
    );
    expect(s.task.state.task).toBe('running');
    await s.stop();
  });

  it('five_hour 99.2 plus seven_day 99.6 in one observation: the short window wins, the step waits on the route', async () => {
    const { s } = await startedThen((book) => {
      const seen = windowFactOf(
        {
          usedPct: 99.6,
          resetAt: T + 72 * H,
          refusal: false,
          window: 'seven_day',
          windows: {
            five_hour: { usedPct: 99.2, resetAt: T + 2 * H },
            seven_day: { usedPct: 99.6, resetAt: T + 72 * H },
          },
        },
        T,
      );
      book.observe({
        ...seven(ROUTE.route.id),
        usedPct: seen.usedPct,
        resetAt: seen.resetAt,
        window: seen.window,
      });
    });
    await s.until((t) => t.state.task === 'waiting-window', 2_000);
    await pause(60);
    expect(s.port.opened).toHaveLength(1);
    expect(tiers(s).some((t) => t.output.stepDown !== undefined)).toBe(false);
    await s.stop();
  });

  it('a model the human named (role row implement → opus): no step-down, the step waits', async () => {
    const { s } = await startedThen((book) => book.observe(seven(ROUTE.route.id)), {
      lead: { profile: 'balanced' },
      leadSection: {
        projects: { r1: { roles: { implement: { tier: 'ceiling', model: 'opus' } } } },
      },
    });
    await s.until((t) => t.state.task === 'waiting-window', 2_000);
    await pause(60);
    expect(s.port.opened).toHaveLength(1);
    const refusal = tiers(s).at(-1)!;
    expect(refusal.output).toMatchObject({ refused: true });
    expect(refusal.reasons.join('\n')).toContain(
      'long window seven_day: the model is the user choice',
    );
    await s.stop();
  });

  it('codex without model rungs: a long window has no rung to step to, the step waits', async () => {
    const { s } = await startedThen((book) => book.observe(seven(CODEX.route.id)), {
      routes: [CODEX],
    });
    await s.until((t) => t.state.task === 'waiting-window', 2_000);
    await pause(60);
    expect(s.port.opened).toHaveLength(1);
    expect(tiers(s).at(-1)!.reasons.join('\n')).toContain('codex has no model rungs');
    await s.stop();
  });

  it('a step waiting on a short window resumes one rung lower when the window turns long: a tier line names the model move', async () => {
    const book = new WindowBook();
    const s = await stand(SCENARIO, {
      model: { 'first:0': 'hold', 'first:1': 'hold' },
      economy: economy(book),
      journalSessions: true,
    });
    await s.until(() => s.port.sessions.size === 1);
    book.observe({
      ...seven(ROUTE.route.id),
      resetAt: T + 2 * H,
      window: 'five_hour',
    });
    const first = stepOf(s, 'first')!;
    s.port.turnEnd(first);
    await s.until((t) => t.state.task === 'waiting-window', 2_000);
    expect(s.port.opened).toHaveLength(1);
    book.observe({ ...seven(ROUTE.route.id), at: T + 1 });
    await s.until(() => s.port.opened.length === 2, 2_000);
    const moved = tiers(s).at(-1)!;
    expect(moved.stepId).toBe(first);
    expect(moved.output).toMatchObject({
      model: 'sonnet',
      stepDown: { window: 'seven_day', from: 'opus', to: 'sonnet' },
    });
    expect(moved.reasons).toContain(
      'the step resumes on a route or model other than its last session',
    );
    await s.stop();
  });

  it('plan step with the standard floor at a long 99 percent window: the floor yields, plan runs on sonnet·xhigh', async () => {
    const book = new WindowBook();
    book.observe(seven(ROUTE.route.id));
    const s = await stand(PLAN, {
      model: { 'plan:0': 'hold' },
      economy: economy(book),
      journalSessions: true,
      planFloor: { choice: 'standard', source: 'profile' },
    });
    await s.until(() => s.port.opened.length === 1, 2_000);
    const line = tiers(s).at(-1)!;
    expect(line.output).toMatchObject({
      model: 'sonnet',
      effort: 'xhigh',
      sources: { model: 'window-step-down', effort: 'window-step-down' },
      stepDown: { window: 'seven_day', from: 'opus', to: 'sonnet' },
    });
    await s.stop();
  });
});
