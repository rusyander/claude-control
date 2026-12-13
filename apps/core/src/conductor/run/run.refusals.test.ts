import { describe, expect, it } from 'vitest';
import { CORE_STOP_ABORT } from '@agentdeck/contracts/core/routes';
import { readJournalLines } from '../../journal/read-lines.ts';
import { SESSION_REFUSALS_CAP, SESSION_REFUSED_SIGNAL } from './perform.ts';
import { stand, type Stand } from './__fixtures__/run-harness.ts';

/**
 * Отказы дороги сессии на исполнителе: чем кончается шаг на пределе отказов (`no-route` — только
 * если все отказы подряд — сбой среды маршрута), чей `aborted` не судится (только своё снятие
 * подготовки) и что остановка ядра (`stop('keep')`) не ждёт подготовку, ждущую маршрут.
 */

const FEATURE = { id: 'feature', version: 1 };
const ROUTE_DOWN = {
  reason: 'session road refused: route_unavailable: model crashed; reload failed',
  kind: 'route-unavailable' as const,
};
const OTHER = { reason: 'session road refused: launch failed: spawn ENOENT' };

const lines = (s: Stand) => readJournalLines(s.dir, s.taskId).lines;
const refusalDetails = (s: Stand) =>
  lines(s)
    .filter(
      (l) =>
        l.kind === 'signal' && (l.data as { signal: string }).signal === SESSION_REFUSED_SIGNAL,
    )
    .map((l) => (l.data as { detail: string }).detail);
const firstEnded = (s: Stand) => {
  const line = lines(s).find((l) => l.kind === 'step.ended');
  return line ? (line.data as { outcome: string; reason?: string }) : undefined;
};

describe('conductor session refusals: the cap verdict, whose abort is not judged, core stop', () => {
  it('route_unavailable on every refusal → no-route; one other refusal among them (even the last being route_unavailable) → no-outcome', async () => {
    const down = await stand(FEATURE, { openRefuses: [ROUTE_DOWN, ROUTE_DOWN, ROUTE_DOWN] });
    await down.until(() => firstEnded(down) !== undefined);
    expect(firstEnded(down)?.reason).toBe(
      `no-route: session refused ${SESSION_REFUSALS_CAP} times: ${ROUTE_DOWN.reason}`,
    );
    await down.stop();

    const mixed = await stand(FEATURE, { openRefuses: [OTHER, OTHER, ROUTE_DOWN] });
    await mixed.until(() => firstEnded(mixed) !== undefined);
    expect(refusalDetails(mixed).slice(0, 3)).toEqual([
      `1/3: ${OTHER.reason}`,
      `2/3: ${OTHER.reason}`,
      `3/3: ${ROUTE_DOWN.reason}`,
    ]);
    expect(firstEnded(mixed)?.reason).toBe(
      `no-outcome: session refused ${SESSION_REFUSALS_CAP} times: ${ROUTE_DOWN.reason}`,
    );
    await mixed.stop();
  });

  it('a route «aborted» refusal without this run aborting the preparation counts as a refusal: journaled, the step ends at the cap', async () => {
    const aborted = { reason: 'aborted: model reload wait', kind: 'aborted' as const };
    const s = await stand(FEATURE, { openRefuses: [aborted, aborted, aborted] });
    await s.until(() => firstEnded(s) !== undefined);
    expect(refusalDetails(s).slice(0, 3)).toEqual([
      `1/3: ${aborted.reason}`,
      `2/3: ${aborted.reason}`,
      `3/3: ${aborted.reason}`,
    ]);
    expect(firstEnded(s)?.reason).toBe(
      `no-outcome: session refused ${SESSION_REFUSALS_CAP} times: ${aborted.reason}`,
    );
    await s.stop();
  });

  it('core stop (keep) while a step waits for its route: the preparation is aborted, stop returns, nothing judged', async () => {
    const s = await stand(FEATURE, { openRefuses: ['wait'] });
    await s.until(() => s.port.opened.length === 1);
    const stopped = s.run.stop('keep').then(() => 'stopped' as const);
    const late = new Promise<'hung'>((done) => setTimeout(() => done('hung'), 3_000));
    expect(await Promise.race([stopped, late])).toBe('stopped');
    expect(s.port.aborts).toBe(1);
    // Причина — остановка ядра: маршрут держит место задачи в очереди слота для следующего ядра.
    expect(s.port.abortReasons).toEqual([CORE_STOP_ABORT]);
    expect(refusalDetails(s)).toEqual([]);
    expect(firstEnded(s)).toBeUndefined();
    s.task.close();
  });

  it('task end (stop end) while a step waits for its route: the preparation is aborted without the core-stop reason', async () => {
    const s = await stand(FEATURE, { openRefuses: ['wait'] });
    await s.until(() => s.port.opened.length === 1);
    await s.run.stop('end');
    expect(s.port.aborts).toBe(1);
    expect(s.port.abortReasons).toHaveLength(1);
    expect(s.port.abortReasons[0]).not.toBe(CORE_STOP_ABORT);
    s.task.close();
  });

  it('a preparation that starts after core stop (keep) is aborted at once on the late path, still with the core-stop reason', async () => {
    let entered = false;
    let release: () => void = () => undefined;
    const gate = new Promise<void>((done) => (release = done));
    // Крючок брифа держит шаг до `open`: `stop('keep')` приходит раньше, чем подготовка началась.
    const s = await stand(FEATURE, { openRefuses: ['wait'] }, [
      {
        preStep: async () => {
          entered = true;
          await gate;
          return { verdict: { ok: true }, sections: [] };
        },
      },
    ]);
    await s.until(() => entered);
    const stopped = s.run.stop('keep').then(() => 'stopped' as const);
    release();
    const late = new Promise<'hung'>((done) => setTimeout(() => done('hung'), 3_000));
    expect(await Promise.race([stopped, late])).toBe('stopped');
    expect(s.port.opened).toHaveLength(1);
    // Без причины маршрут счёл бы снятие отказом от ожидания и снял место задачи в очереди слота.
    expect(s.port.abortReasons).toEqual([CORE_STOP_ABORT]);
    expect(refusalDetails(s)).toEqual([]);
    expect(firstEnded(s)).toBeUndefined();
    s.task.close();
  });
});
