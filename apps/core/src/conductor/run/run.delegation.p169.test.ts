import type { JournalLine } from '@agentdeck/contracts/core/journal';
import type { LimitFact } from '@agentdeck/contracts/core/economy';
import { afterEach, describe, expect, it } from 'vitest';
import { WindowBook } from '../../economy/window/index.ts';
import { tierRows, sessionsOf } from './__fixtures__/delegation-stand.ts';
import {
  D_ROUTE_ID,
  DELEGATE_WIRE_MODEL,
  QWEN_MECHANICAL,
  launchTriples,
  leadOn,
  runLane,
  type LaneRun,
} from './__fixtures__/delegation-lanes.ts';

/**
 * P169 под делегированием (этап 18, §3.10, G7) на настоящем цикле дирижёра: работа ушла делегату,
 * потом окно `five_hour` отказало D. Шаг ревью — роль ведущего, он остаётся на D и ждёт сброса
 * окна (`waiting-window`): делегат ревью не берёт, ни одного запроса к его модели сверх работы, ни
 * одного сеанса сверх двух. Контроль: то же без отказа — ревью идёт на D и задача кончена.
 */

const H = 3_600_000;
const REFUSAL: LimitFact = {
  routeId: D_ROUTE_ID,
  limitKind: 'window',
  usedPct: 100,
  resetAt: 1_000 + 2 * H,
  refusal: true,
  source: 'cli-event',
  at: 1_000,
  window: 'five_hour',
};

let run: LaneRun | null = null;
afterEach(async () => {
  await run?.stub.close();
  run = null;
});

const requests = (r: LaneRun, model: string) =>
  r.stub.stub.requests.filter((q) => q.model === model).length;

async function laneWith(refuseAfterWork: boolean): Promise<LaneRun> {
  const book = new WindowBook();
  return runLane({
    routes: launchTriples({ enabled: true, allow: [QWEN_MECHANICAL] }),
    lead: leadOn(),
    windows: book,
    hooks: [
      {
        postStep: async (s) => {
          if (refuseAfterWork && s.def.id === 'work') book.observe(REFUSAL);
          return { verdict: { ok: true }, facts: {} };
        },
      },
    ],
    until: refuseAfterWork
      ? (t) => t.state.task === 'waiting-window'
      : (t) => t.state.task === 'done' || t.state.task === 'failed',
    // Отрицательные утверждения («ревью не открылось», «у opus нет запросов») читаются после покоя:
    // ревью, открывшееся позже момента `waiting-window`, иначе не поймано (F-291).
    ...(refuseAfterWork ? { settleMs: 300 } : {}),
  });
}

describe('stage 18 P169 × G7: the refusal of D after a delegated piece holds the review, the delegate does not take it', () => {
  it('control: no refusal — the piece goes to the delegate, the review runs on D, the task is done', async () => {
    run = await laneWith(false);
    expect(run.stand.task.state.task).toBe('done');
    expect(
      tierRows(run).map((t) => [t.stepDefId, t.out.adapter, t.out.delegated ?? false]),
    ).toEqual([
      ['work', 'qwen', true],
      ['review', 'claude', false],
    ]);
    expect(requests(run, DELEGATE_WIRE_MODEL)).toBe(1);
    expect(requests(run, 'opus')).toBeGreaterThan(0);
    // Тот же счёт порта при живом ревью — два запуска: счётчик способен показать лишний сеанс (F-274).
    expect(run.stand.port.opened).toHaveLength(2);
  });

  it('refusal after the delegated work: the task waits in waiting-window, the review opens no session on any route', async () => {
    run = await laneWith(true);
    expect(run.stand.task.state.task).toBe('waiting-window');
    // Один сеанс — работа делегата; ревью не началось ни у D, ни у делегата.
    expect(sessionsOf(run).map((s) => [s.stepDefId, s.adapter])).toEqual([['work', 'qwen']]);
    // Порт сеансов считает каждый запуск сам (не по часам): ревью не просило сеанса ни у кого (F-274).
    expect(run.stand.port.opened).toHaveLength(1);
    expect(requests(run, DELEGATE_WIRE_MODEL)).toBe(1);
    expect(requests(run, 'opus')).toBe(0);
    // Суд маршрута назвал и отказ окна D, и причину, по которой делегат ревью не взял: тройка с
    // ролями механики и второго ревью — не маршрут для роли ведущего. Сеансы делегата плановый
    // маршрут D не двигают (G7): `started:false`, выбор как на запуске.
    const refused = run
      .lines()
      .filter((l): l is JournalLine<'decision'> => l.kind === 'decision')
      .filter((l) => l.data.class === 'tier')
      .at(-1);
    expect(refused?.data.reasons).toEqual(
      expect.arrayContaining([
        'every allowed route of this step is held or blocked',
        'route qwen/cli-login:qwen/* not granted for a lead role: mechanical, cross-review only (default provider claude)',
        `route claude/${D_ROUTE_ID}/* skipped: window refused`,
      ]),
    );
    expect(refused?.data.output).toMatchObject({ refused: true, started: false });
  });
});
