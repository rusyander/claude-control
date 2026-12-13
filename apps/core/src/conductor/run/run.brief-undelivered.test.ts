import { describe, expect, it } from 'vitest';
import { readJournalLines } from '../../journal/read-lines.ts';
import { SESSION_REFUSALS_CAP, SESSION_REFUSED_SIGNAL } from './perform.ts';
import { stand, type Stand } from './__fixtures__/run-harness.ts';
import {
  BRIEF_UNDELIVERED,
  LOOP_NO_PROGRESS_SIGNAL,
  SEND_UNDELIVERED,
  UNDELIVERED_TEXT_MAX,
} from './run.ts';

/**
 * D4 (прогон 20.11): отправка вводной отказала (насос не донёс её до CLI) — раньше отказ уходил в
 * `perform.failed` (core.jsonl), действие числилось застрявшим, шаг стоял `running` с живой сессией
 * без задания. Теперь это отказ дороги: сессия снимается деревом, строка `session-refused` в журнале
 * задачи, шаг повторяется новой сессией; на `SESSION_REFUSALS_CAP`-м подряд — конец `no-outcome`.
 * Остановка ядра посреди отказа не судится и сессию не снимает: её прикрепит следующее ядро.
 */

const FEATURE = { id: 'feature', version: 1 };
const UNDELIVERED = 'session not live: unknown (channel: hello timeout); connect attempt 5/5';
const reject = (): Promise<void> => Promise.reject(new Error(UNDELIVERED));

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

describe('D4 conductor: a rejected brief send is a session refusal, never a hung step', () => {
  it('D4 brief undelivered: the first brief send rejects — that session is ended (tree), session-refused 1/3 names the cause, the same step opens a new session that gets the brief and finishes', async () => {
    const s = await stand(FEATURE, { sendFails: [reject] });
    await s.until(() => firstEnded(s) !== undefined);
    const [failed] = s.port.failedSends;
    expect(failed).toBeDefined();
    expect(s.port.ends).toContainEqual({ sessionId: failed, mode: 'tree' });
    expect(refusalDetails(s)).toEqual([
      `1/${SESSION_REFUSALS_CAP}: brief-undelivered: ${UNDELIVERED}`,
    ]);
    expect(s.port.opened.map((x) => x.stepId).slice(0, 2)).toEqual([
      s.port.opened[0]!.stepId,
      s.port.opened[0]!.stepId,
    ]);
    const fresh = [...s.port.sessions.entries()].find(
      ([id, x]) => id !== failed && x.stepId === s.port.opened[0]!.stepId,
    );
    expect(fresh?.[1].sends.map((x) => x.cmdId)).toEqual([s.port.opened[0]!.stepId]);
    expect(firstEnded(s)?.outcome).toBe('done');
    await s.stop();
  });

  it(`D4 brief undelivered cap: ${SESSION_REFUSALS_CAP} rejected brief sends in a row end the step no-outcome with the cause, as any repeated refusal`, async () => {
    const s = await stand(FEATURE, { sendFails: [reject, reject, reject] });
    await s.until(() => firstEnded(s) !== undefined);
    expect(refusalDetails(s).slice(0, 3)).toEqual([
      `1/3: brief-undelivered: ${UNDELIVERED}`,
      `2/3: brief-undelivered: ${UNDELIVERED}`,
      `3/3: brief-undelivered: ${UNDELIVERED}`,
    ]);
    expect(firstEnded(s)).toEqual(
      expect.objectContaining({
        outcome: 'failed',
        reason: `no-outcome: session refused ${SESSION_REFUSALS_CAP} times: brief-undelivered: ${UNDELIVERED}`,
      }),
    );
    expect(s.port.ends.filter((e) => e.mode === 'tree')).toHaveLength(3);
    // Три отказа подряд — законные повторы одного действия: ниже предела защиты от повтора без результата.
    expect(
      lines(s).filter(
        (l) =>
          l.kind === 'signal' && (l.data as { signal: string }).signal === LOOP_NO_PROGRESS_SIGNAL,
      ),
    ).toHaveLength(0);
    await s.stop();
  });

  it('D4 residual brief.sent after delivery: the economy hears the outcome of each opening send — the rejected session `false` (its brief is forgotten, no brief.sent), the fresh session `true` only after its send was acked', async () => {
    const heard: [string, boolean, number][] = [];
    const box: { s?: Stand } = {};
    const s = await stand(FEATURE, {
      sendFails: [reject],
      economy: {
        windows: () => [],
        opening: () => 'the brief',
        openingDelivered: (_task, _step, sessionId, delivered) => {
          heard.push([
            sessionId,
            delivered,
            box.s?.port.sessions.get(sessionId)?.sends.length ?? -1,
          ]);
        },
      },
    });
    box.s = s;
    await s.until(() => firstEnded(s) !== undefined);
    const [failed] = s.port.failedSends;
    const fresh = [...s.port.sessions.keys()].find((id) => id !== failed)!;
    // Третье поле — сколько отправок порт сессии принял к моменту исхода: `true` — после записи.
    expect(heard.slice(0, 2)).toEqual([
      [failed, false, 0],
      [fresh, true, 1],
    ]);
    await s.stop();
  });

  it('D4 residual brief.sent near-miss: the economy throwing on a delivered opening is noted, never a refusal — the step goes on and finishes', async () => {
    const notes: string[] = [];
    const s = await stand(FEATURE, {
      note: (event) => notes.push(event),
      economy: {
        windows: () => [],
        opening: () => 'the brief',
        openingDelivered: () => {
          throw new Error('journal append failed');
        },
      },
    });
    await s.until(() => firstEnded(s) !== undefined);
    expect(refusalDetails(s)).toEqual([]);
    expect(notes).toContain('brief.journal-failed');
    expect(firstEnded(s)?.outcome).toBe('done');
    await s.stop();
  });

  it('D4 brief undelivered near-miss: the send rejects only after core stop (keep) — nothing judged, the session is not ended, stop returns; F-56 the economy still hears `false`, so what it assembled is not owed to a session nobody will confirm', async () => {
    let fail: () => void = () => undefined;
    const gate = (): Promise<void> =>
      new Promise<void>((_done, no) => {
        fail = () => no(new Error('session closed'));
      });
    const heard: [string, boolean][] = [];
    const events: string[] = [];
    const s = await stand(FEATURE, {
      sendFails: [gate],
      note: (event) => events.push(event),
      economy: {
        windows: () => [],
        opening: () => 'the brief',
        openingDelivered: (_task, _step, sessionId, delivered) => {
          heard.push([sessionId, delivered]);
        },
      },
    });
    await s.until(() => s.port.failedSends.length === 1);
    const stopped = s.run.stop('keep');
    fail();
    await stopped;
    expect(refusalDetails(s)).toEqual([]);
    expect(s.port.ends).toEqual([]);
    expect(firstEnded(s)).toBeUndefined();
    expect(heard).toEqual([[s.port.failedSends[0]!, false]]);
    // Обычная остановка — не сбой: ни `perform.failed`, ни `loop.failed`.
    expect(events).not.toContain('perform.failed');
    expect(events).not.toContain('loop.failed');
    s.task.close();
  });

  it('F-54 the refusal count restarts after a delivered opening: two rejected briefs, a delivered one, then one rejected reminder on the SAME step is 1/3 — not the third refusal that would end the step', async () => {
    let reminders = 0;
    const s = await stand(FEATURE, {
      model: { 'intake:0': 'silent' },
      sendFails: [reject, reject],
      sendRejects: ({ cmdId }) =>
        cmdId.startsWith('remind:') && reminders++ === 0 ? new Error(UNDELIVERED) : undefined,
    });
    await s.until(() => refusalDetails(s).length >= 3);
    expect(refusalDetails(s).slice(0, 3)).toEqual([
      `1/3: ${BRIEF_UNDELIVERED}: ${UNDELIVERED}`,
      `2/3: ${BRIEF_UNDELIVERED}: ${UNDELIVERED}`,
      `1/3: ${SEND_UNDELIVERED}: ${UNDELIVERED}`,
    ]);
    expect(firstEnded(s)).toBeUndefined();
    await s.stop();
  });

  it('F-55 the economy hears `true` only after the host ACKED the opening send, not after the write: while the ack is held it hears nothing, once released `true`', async () => {
    const heard: [string, boolean][] = [];
    let release: () => void = () => undefined;
    let held = false;
    const s = await stand(FEATURE, {
      sendAck: () => {
        if (held) return undefined;
        held = true;
        return new Promise<void>((done) => {
          release = done;
        });
      },
      economy: {
        windows: () => [],
        opening: () => 'the brief',
        openingDelivered: (_task, _step, sessionId, delivered) => {
          heard.push([sessionId, delivered]);
        },
      },
    });
    await s.until(() => held);
    const [id, sess] = [...s.port.sessions.entries()][0]!;
    expect(sess.sends).toHaveLength(1);
    // Порог без часов: ход модели на это слово идёт следующей макрозадачей после записи
    // (`setImmediate` подделки), а подтверждение без ожидания ack прозвучало бы ещё микрозадачами
    // той же отправки — к виденной строке `step.claimed` оно было бы уже в `heard`.
    await s.until(() => Object.values(s.task.state.steps).some((st) => st.claim !== undefined));
    expect(heard).toEqual([]);
    release();
    await s.until(() => heard.length > 0);
    expect(heard[0]).toEqual([id, true]);
    await s.stop();
  });

  it('F-57 ending the session that did not get its brief fails: the refusal still stands (session-refused, same step reopens), the opening is not rejected and the step does not stay running', async () => {
    const notes: string[] = [];
    const s = await stand(FEATURE, {
      sendFails: [reject],
      endRejects: new Error('tree stop failed'),
      note: (event) => notes.push(event),
    });
    await s.until(() => firstEnded(s) !== undefined);
    expect(notes).toContain('session.end-failed');
    expect(refusalDetails(s)).toEqual([
      `1/${SESSION_REFUSALS_CAP}: ${BRIEF_UNDELIVERED}: ${UNDELIVERED}`,
    ]);
    expect(notes).not.toContain('loop.failed');
    expect(firstEnded(s)?.outcome).toBe('done');
    await s.stop();
  });

  it('F-58 the text of a send failure that reaches the journal is capped — a long channel message does not fill the refusal row', async () => {
    const long = (): Promise<void> => Promise.reject(new Error('x'.repeat(5000)));
    const s = await stand(FEATURE, { sendFails: [long] });
    await s.until(() => refusalDetails(s).length > 0);
    expect(refusalDetails(s)[0]).toBe(
      `1/${SESSION_REFUSALS_CAP}: ${BRIEF_UNDELIVERED}: ${'x'.repeat(UNDELIVERED_TEXT_MAX)}`,
    );
    await s.stop();
  });
});
