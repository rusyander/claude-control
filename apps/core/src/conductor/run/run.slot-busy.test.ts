import { describe, expect, it } from 'vitest';
import { readJournalLines } from '../../journal/read-lines.ts';
import { SESSION_REFUSALS_CAP, SESSION_REFUSED_SIGNAL, SLOT_BUSY_CAP } from './perform.ts';
import { LOOP_NO_PROGRESS_SIGNAL } from './run.ts';
import { stand, type Stand } from './__fixtures__/run-harness.ts';

/**
 * F-118: делегат не ждёт занятое место карты своей модели, дорога отдаёт отказ `slot-busy`. Он
 * записан строкой `signal`, но в `SESSION_REFUSALS_CAP` не входит: повтор судится заново и идёт на D,
 * а не к концу шага `no-outcome`. Свой широкий предел только не даёт гонке крутиться вечно.
 */

const FEATURE = { id: 'feature', version: 1 };
const BUSY = {
  reason: 'session road refused: local_slot_busy: the map slot is held',
  kind: 'slot-busy' as const,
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

describe('conductor session refusals: slot-busy is recorded but not counted (F-118)', () => {
  it(`${SESSION_REFUSALS_CAP} slot-busy refusals in a row (the count that ends a step for any other refusal) do not end it; the session then opens`, async () => {
    const n = SESSION_REFUSALS_CAP;
    // Порт стенда забирает отказы из массива по одному — ему отдаётся копия.
    const s = await stand(FEATURE, {
      openRefuses: Array.from({ length: n }, () => ({ ...BUSY })),
    });
    await s.until(() => s.port.opened.length === n + 1);
    expect(firstEnded(s)?.reason ?? '').not.toMatch(/session refused/);
    expect(refusalDetails(s)).toHaveLength(n);
    expect(refusalDetails(s)[0]).toBe(
      `slot busy 1/${SLOT_BUSY_CAP} (not counted toward ${SESSION_REFUSALS_CAP}): ${BUSY.reason}`,
    );
    await s.stop();
  });

  it('slot-busy among other refusals leaves their count alone: two others then slot-busy then one other still reach the cap only at the third counted one', async () => {
    const s = await stand(FEATURE, {
      openRefuses: [OTHER, OTHER, { ...BUSY }, OTHER],
    });
    await s.until(() => firstEnded(s) !== undefined);
    expect(refusalDetails(s).slice(0, 4)).toEqual([
      `1/3: ${OTHER.reason}`,
      `2/3: ${OTHER.reason}`,
      `slot busy 1/${SLOT_BUSY_CAP} (not counted toward 3): ${BUSY.reason}`,
      `3/3: ${OTHER.reason}`,
    ]);
    expect(firstEnded(s)?.reason).toBe(`no-outcome: session refused 3 times: ${OTHER.reason}`);
    await s.stop();
  });

  it(`a race that keeps the slot busy ends the step no-route at ${SLOT_BUSY_CAP}, never loops forever`, async () => {
    const busy = Array.from({ length: SLOT_BUSY_CAP }, () => ({ ...BUSY }));
    const s = await stand(FEATURE, { openRefuses: busy });
    await s.until(() => firstEnded(s) !== undefined);
    expect(firstEnded(s)?.reason).toBe(
      `no-route: session refused ${SLOT_BUSY_CAP} times, the map slot stayed busy: ${BUSY.reason}`,
    );
    await s.stop();
  });
});

describe('conductor session refusals: mixed refusals always end the step (F-117)', () => {
  const noProgress = (s: Stand) =>
    lines(s).filter(
      (l) =>
        l.kind === 'signal' && (l.data as { signal: string }).signal === LOOP_NO_PROGRESS_SIGNAL,
    );
  const B = (): typeof BUSY => ({ ...BUSY });
  const O = (): typeof OTHER => ({ ...OTHER });
  // Каждая смесь содержит минимум одно занятое место и один обычный отказ и не набирает ни 3 обычных,
  // ни `SLOT_BUSY_CAP` занятых: прежде шаг после четвёртого отказа не кончался и задача ждала без конца.
  const MIXES: Record<string, (typeof BUSY | typeof OTHER)[]> = {
    'O,O,B,B,B,O': [O(), O(), B(), B(), B(), O()],
    'B,B,B,O,O,O': [B(), B(), B(), O(), O(), O()],
    'O,B,O,B,B,O': [O(), B(), O(), B(), B(), O()],
  };
  for (const [name, refuses] of Object.entries(MIXES)) {
    it(`${name}: the step ends with a named reason at the ${SLOT_BUSY_CAP}th refusal, the loop guard stays quiet`, async () => {
      const s = await stand(FEATURE, { openRefuses: refuses });
      await s.until(() => firstEnded(s) !== undefined);
      expect(firstEnded(s)?.reason).toMatch(
        new RegExp(`^no-outcome: session refused ${SLOT_BUSY_CAP} times \\(`),
      );
      expect(refusalDetails(s)).toHaveLength(SLOT_BUSY_CAP);
      expect(s.port.opened.length).toBe(SLOT_BUSY_CAP);
      expect(noProgress(s)).toEqual([]);
      await s.stop();
    });
  }

  it('one counted refusal short of the mixed cap keeps the step alive: the next open succeeds', async () => {
    const s = await stand(FEATURE, { openRefuses: [O(), B(), B()] });
    await s.until(() => s.port.opened.length === 4);
    expect(firstEnded(s)?.reason ?? '').not.toMatch(/session refused/);
    expect(refusalDetails(s)).toHaveLength(3);
    await s.stop();
  });
});
