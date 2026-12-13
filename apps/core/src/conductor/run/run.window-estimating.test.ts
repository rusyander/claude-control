import { claudeRunFacts } from '@agentdeck/providers/claude';
import { tierLadderOf } from '@agentdeck/providers/ladder';
import { describe, expect, it } from 'vitest';
import type { LimitFact, WindowDecision } from '@agentdeck/contracts/core/economy';
import type { JournalDataV1, JournalLine } from '@agentdeck/contracts/core/journal';
import type { Scenario } from '@agentdeck/contracts/core/scenario';
import { windowWaitOf } from '../../api/task-view-s12.ts';
import { readJournalLines } from '../../journal/read-lines.ts';
import type { TierLadder } from '../../economy/tier.types.ts';
import { decideWindow } from '../../economy/window/index.ts';
import { presetStep } from '../scenario/presets.ts';
import { ROUTE, stand, type Stand } from './__fixtures__/run-harness.ts';
import type { RunEconomy } from './run.types.ts';

/**
 * Ожидание окна на оценке (s13, прогон ts-s-01 001h): разведка сделана, CLI сообщил недельное окно
 * на 90 % (`held`, сброс через дни), следующий шаг оценки (разбор) начат — и дальше журнал молчал
 * всё ожидание: `windowMove` переводил в `waiting-window` только задачу `running`. Карточки ожидания
 * не было, рабочее время шло, и после сброса шаг с бюджетом падал в «время вышло», не сделав хода.
 * Настоящие цикл, журнал, `decideNext`, `windowWaitOf`; подменены только сессия модели и книга окон.
 * С P214 порог — 99 %, а длинное окно (сброс дальше 5 ч) ведёт шаг ступенью ниже: ожидание здесь
 * доказывает пятичасовое окно, длинное — последний случай.
 */

const CODEX: JournalDataV1['task.created']['allowedRoutes'][number] = {
  adapter: 'codex',
  route: { kind: 'stub', id: 'stub-codex' },
  modelPattern: '*',
};

/** Поддельные часы стенда стартуют с 1_760_000_000_000; сброс пятичасового окна — через 4 ч. */
const START = 1_760_000_000_000;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const RESET = START + 4 * HOUR;

const LADDERS: Readonly<Record<string, TierLadder>> = {
  claude: tierLadderOf(claudeRunFacts) as TierLadder,
};

/**
 * Книга окон стенда: вердикт — настоящий `decideWindow` по факту CLI на 99.5 % (P214: короткое
 * окно держит, длинное — ступень ниже). `ladders` — лестницы суда `tier`; без них у CLI ступеней
 * нет, и длинное окно тоже держит.
 */
function book(ladders?: Readonly<Record<string, TierLadder>>): RunEconomy & {
  held(routeId: string, resetAt: number, window?: string): void;
  clear(routeId: string): void;
} {
  const by = new Map<string, WindowDecision>();
  return {
    held(routeId, resetAt, window = 'five_hour') {
      const fact: LimitFact = {
        routeId,
        limitKind: 'window',
        usedPct: 99.5,
        resetAt,
        refusal: false,
        source: 'cli-event',
        at: START,
        window,
      };
      by.set(routeId, decideWindow([fact], routeId, 'window', START));
    },
    clear(routeId) {
      by.delete(routeId);
    },
    windows: (routeId) => {
      const d = by.get(routeId);
      return d ? [d] : [];
    },
    routingEnv: () => ({ windows: [...by.values()], ...(ladders ? { tier: { ladders } } : {}) }),
    recheckMs: 10,
  };
}

/** Разбор с бюджетом 30 минут: сценарий человека может его задать, пресеты — нет. */
const EST: Scenario = {
  id: 'estimate-window',
  version: 1,
  title: 't',
  steps: [
    presetStep('recon', 'research', 'Разведка', []),
    { ...presetStep('intake', 'intake', 'Разбор запроса', ['recon']), budget: { minutes: 30 } },
    presetStep('plan', 'plan', 'План', ['intake']),
  ],
};

const lines = (s: Stand): JournalLine[] => readJournalLines(s.dir, s.taskId).lines;
const stepOf = (s: Stand, defId: string): string | undefined =>
  Object.entries(s.task.state.steps).find(([, r]) => r.stepDefId === defId)?.[0];

/** Разведка идёт на claude; окно claude становится `held` посреди хода; разведка заявляет готово. */
async function reconDoneThenHeld(
  resetAt = RESET,
  opts: { ladders?: Readonly<Record<string, TierLadder>>; window?: string } = {},
): Promise<{ s: Stand; econ: ReturnType<typeof book> }> {
  const econ = book(opts.ladders);
  const s = await stand(EST, {
    estimate: true,
    model: { 'recon:0': 'hold', 'intake:0': 'hold' },
    economy: econ,
    routes: [ROUTE, CODEX],
    journalSessions: true,
  });
  await s.until(() => s.port.sessions.size === 1);
  expect(s.task.state.task).toBe('estimating');
  econ.held(ROUTE.route.id, resetAt, opts.window);
  // Строку пишет проводка экономики, когда CLI сообщает окно (ts-s-01, seq 47).
  s.task.append({
    kind: 'window.state',
    actor: 'core',
    data: { routeId: ROUTE.route.id, limitKind: 'window', verdict: 'held', resetAt },
  });
  s.port.act(stepOf(s, 'recon')!, 'claim');
  await s.until(() => stepOf(s, 'intake') !== undefined);
  return { s, econ };
}

describe('window wait during the estimate phase (s13-001h, ts-s-01)', () => {
  it('a held window after recon: the intake wait is named — card with the route, reset and offers, no session opens', async () => {
    const { s } = await reconDoneThenHeld();
    const intake = stepOf(s, 'intake')!;
    await s.until(() => windowWaitOf(s.task.state, lines(s)) !== null, 2_000);
    expect(windowWaitOf(s.task.state, lines(s))).toMatchObject({
      stepId: intake,
      routeId: ROUTE.route.id,
      verdict: 'held',
      resetAt: RESET,
      offers: ['cli:codex'],
    });
    // Ожидание — переход в журнале, а задача осталась оценкой: запуск и деление её не потеряют.
    expect(s.task.state.task).toBe('estimating');
    expect(s.port.opened).toHaveLength(1);
    await s.stop();
  });

  it('four hours of waiting are not work: after the reset intake opens on claude instead of «time is up», still estimating', async () => {
    const { s, econ } = await reconDoneThenHeld();
    await s.until(() => windowWaitOf(s.task.state, lines(s)) !== null, 2_000);
    const workBefore = s.task.state.work.activeMs;
    s.clock.advance(4 * HOUR);
    econ.clear(ROUTE.route.id);
    s.task.append({
      kind: 'window.state',
      actor: 'core',
      data: { routeId: ROUTE.route.id, limitKind: 'window', verdict: 'open', resetAt: null },
    });
    await s.until(() => s.port.opened.length >= 2, 2_000);
    expect(s.port.opened[1]!.def.id).toBe('intake');
    const tier = s.port.opened[1]!.routing?.tier;
    expect(tier?.ok && tier.adapter).toBe('claude');
    expect(s.task.state.work.activeMs - workBefore).toBeLessThan(60_000);
    expect(Object.values(s.task.state.asks)).toHaveLength(0);
    expect(s.task.state.task).toBe('estimating');
    expect(windowWaitOf(s.task.state, lines(s))).toBeNull();
    // Выход из ожидания — тоже переход в журнале; флаг снят, и рабочее время снова идёт.
    const events = lines(s)
      .filter((l) => l.kind === 'task.transition')
      .map((l) => (l as JournalLine<'task.transition'>).data.event);
    expect(events).toEqual(['estimate', 'window-wait', 'window-reset']);
    expect(s.task.state.estimateWindow).toBeUndefined();
    await s.stop();
  });

  it('a reset a month away arms no timer past the Node limit: no TimeoutOverflowWarning, the loop does not spin', async () => {
    const warnings: string[] = [];
    const listen = (w: Error): void => {
      warnings.push(w.name);
    };
    process.on('warning', listen);
    try {
      // Длинное окно, но у CLI стенда ступеней нет (лестниц нет): шагать вниз некуда — ждёт.
      const { s } = await reconDoneThenHeld(START + 30 * DAY, { window: 'seven_day' });
      await s.until(() => windowWaitOf(s.task.state, lines(s)) !== null, 2_000);
      await new Promise((r) => setTimeout(r, 50));
      expect(warnings).not.toContain('TimeoutOverflowWarning');
      await s.stop();
    } finally {
      process.off('warning', listen);
    }
  });

  it('a long window at 99 percent (seven_day, reset in three days): intake opens one rung lower on claude at once, no wait card', async () => {
    const { s } = await reconDoneThenHeld(START + 3 * DAY, {
      ladders: LADDERS,
      window: 'seven_day',
    });
    await s.until(() => s.port.opened.length >= 2, 2_000);
    const opened = s.port.opened[1]!;
    expect(opened.def.id).toBe('intake');
    const tier = opened.routing?.tier;
    expect(tier?.ok).toBe(true);
    if (!tier?.ok) throw new Error('tier refused');
    expect(tier).toMatchObject({
      adapter: 'claude',
      route: ROUTE.route,
      model: 'sonnet',
      effort: 'xhigh',
      sources: { model: 'window-step-down', effort: 'window-step-down' },
      stepDown: { window: 'seven_day', from: 'opus', to: 'sonnet' },
    });
    expect(windowWaitOf(s.task.state, lines(s))).toBeNull();
    const events = lines(s)
      .filter((l) => l.kind === 'task.transition')
      .map((l) => (l as JournalLine<'task.transition'>).data.event);
    expect(events).not.toContain('window-wait');
    await s.stop();
  });
});
