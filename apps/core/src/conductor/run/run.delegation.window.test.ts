import type { LimitFact } from '@agentdeck/contracts/core/economy';
import { afterEach, describe, expect, it } from 'vitest';
import { WindowBook } from '../../economy/window/index.ts';
import { delegateRows, sessionsOf, tierRows } from './__fixtures__/delegation-stand.ts';
import {
  D_ROUTE_ID,
  DELEGATE_WIRE_MODEL,
  QWEN_MECHANICAL,
  Q_ROUTE_ID,
  launchTriples,
  leadOn,
  runLane,
  type LaneRun,
} from './__fixtures__/delegation-lanes.ts';

/**
 * P169 × делегирование (этап 18, §3.0 п. 6) на настоящем цикле дирижёра: окно `five_hour` отказало
 * D ещё до шага работы. Суд `delegate` отдал кусок делегату — шаг работы идёт к Qwen Code под его
 * окном, а не ждёт D; ревью — роль ведущего — ждёт сброса окна D (`waiting-window`), делегат его не
 * берёт. Контроль: без разрешения делегата тот же отказ держит и работу — ни одного сеанса.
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

async function refusedFromStart(allow: readonly unknown[]): Promise<LaneRun> {
  const book = new WindowBook();
  book.observe(REFUSAL);
  return runLane({
    routes: launchTriples({ enabled: true, allow }),
    lead: leadOn(),
    windows: book,
    until: (t) => t.state.task === 'waiting-window',
    settleMs: 400,
  });
}

describe("stage 18 P169 × delegation: D's refused window does not hold a delegated step", () => {
  it('the delegated piece runs on the delegate while D is refused; the review then waits for D', async () => {
    run = await refusedFromStart([QWEN_MECHANICAL]);
    expect(run.stand.task.state.task).toBe('waiting-window');
    expect(delegateRows(run)[0]?.verdict).toBe('delegate');
    const work = tierRows(run).find((t) => t.stepDefId === 'work' && t.out.delegated === true);
    expect(work?.out).toMatchObject({ adapter: 'qwen', route: Q_ROUTE_ID, delegated: true });
    expect(work?.reasons).toContain(
      `top pick route claude/${D_ROUTE_ID}/* window refused: a delegated step runs on its delegate under the delegate's own window`,
    );
    expect(sessionsOf(run).map((s) => [s.stepDefId, s.adapter])).toEqual([['work', 'qwen']]);
    expect(requests(run, DELEGATE_WIRE_MODEL)).toBe(1);
    expect(requests(run, 'opus')).toBe(0);
  });

  it('the role floor still binds under the refusal: a delegate below the mechanical floor never takes the piece', async () => {
    const book = new WindowBook();
    book.observe(REFUSAL);
    run = await runLane({
      routes: launchTriples({ enabled: true, allow: [QWEN_MECHANICAL] }),
      lead: leadOn({ floors: { mechanical: 'frontier' } }),
      windows: book,
      until: (t) => t.state.task === 'waiting-window',
      settleMs: 400,
    });
    expect(run.stand.task.state.task).toBe('waiting-window');
    expect(delegateRows(run).map((r) => r.verdict)).not.toContain('delegate');
    expect(sessionsOf(run)).toEqual([]);
    expect(requests(run, DELEGATE_WIRE_MODEL)).toBe(0);
  });

  it('control (P169): no delegate granted — the same refusal holds the work step on D, no session opens', async () => {
    run = await refusedFromStart([]);
    expect(run.stand.task.state.task).toBe('waiting-window');
    expect(sessionsOf(run)).toEqual([]);
    expect(requests(run, DELEGATE_WIRE_MODEL) + requests(run, 'opus')).toBe(0);
  });
});
