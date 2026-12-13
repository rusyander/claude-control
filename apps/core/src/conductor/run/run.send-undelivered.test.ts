import type { CommandEnvelope, CommandKind } from '@agentdeck/contracts/core/commands';
import { describe, expect, it } from 'vitest';
import { readJournalLines } from '../../journal/read-lines.ts';
import { newId } from '../../lib/ids/uuidv7.ts';
import type { CommandProof } from '../../policy/authority/authority.ts';
import { processCommand } from '../commands.ts';
import { commandEnv } from '../commands/__fixtures__/command-env.ts';
import { stand, type Script, type Stand } from './__fixtures__/run-harness.ts';
import { SESSION_REFUSALS_CAP, SESSION_REFUSED_SIGNAL } from './perform.ts';
import { SEND_UNDELIVERED, UNDELIVERED_TEXT_MAX } from './run.ts';
import type { RunEconomy } from './run.types.ts';

/**
 * F-01 (разбор 22.11): отказ отправки вне вводной — слово человека, напоминание, продолжение после
 * сбоя маршрута, пинг прогрева — раньше ронял цикл исполнителя (`loop.failed`: слово человека) или
 * оставлял шаг `running` без хода (напоминание). Теперь один исход для всех: отказ дороги, как у
 * вводной (D4) — сессия снимается деревом, `session-refused` в журнале, шаг повторяется новой
 * сессией; пинг прогрева лишь записывается. F-14: прикреплённая после перезапуска сессия, чья вводная
 * уже дошла, отказом повтора вводной не снимается.
 * Настоящие: цикл исполнителя, `decideNext`, журнал и его свёртка, команды человека; подделана
 * сессия модели (`FakePort`), и отказ задан по виду отправки (`sendRejects`).
 */

const FEATURE = { id: 'feature', version: 1 };
const CHAT = { id: 'chat', version: 1 };
const UNDELIVERED = 'host ack for x timed out after 30000 ms; write attempt 5/5';

const lines = (s: Stand) => readJournalLines(s.dir, s.taskId).lines;
const refusalDetails = (s: Stand) =>
  lines(s)
    .filter(
      (l) =>
        l.kind === 'signal' && (l.data as { signal: string }).signal === SESSION_REFUSED_SIGNAL,
    )
    .map((l) => (l.data as { detail: string }).detail);
const stepEnd = (s: Stand, def: string) => {
  const [id] = Object.entries(s.task.state.steps).find(([, r]) => r.stepDefId === def) ?? [];
  const line = lines(s).find((l) => l.kind === 'step.ended' && l.stepId === id);
  return line ? (line.data as { outcome: string; reason?: string }) : undefined;
};

/** Заметки исполнителя (`deps.note`) — то, что ядро пишет в core.jsonl. */
function noted(): {
  notes: string[];
  /** Причины заметок `session.end-failed` — по ним видно, что назван именно сбой снятия (F-56 r3). */
  endFailed: unknown[];
  /** Тексты заметок `keep-warm.failed` (F-60 r3: под пределом причин). */
  warmFailed: unknown[];
  note: NonNullable<Script['note']>;
} {
  const notes: string[] = [];
  const endFailed: unknown[] = [];
  const warmFailed: unknown[] = [];
  return {
    notes,
    endFailed,
    warmFailed,
    note: (event, data) => {
      notes.push(event);
      if (event === 'session.end-failed') endFailed.push(data.reason);
      if (event === 'keep-warm.failed') warmFailed.push(data.error);
    },
  };
}

const proof = async (): Promise<CommandProof> => ({
  token: 'core',
  nonce: 'valid',
  peer: 'clear',
  signature: 'absent',
});

function command(s: Stand, kind: CommandKind, fields: CommandEnvelope['fields']) {
  const envelope = {
    cmdId: newId(),
    kind,
    target: { taskId: s.taskId },
    fields,
    proof: {},
  } as CommandEnvelope;
  return processCommand(s.task, envelope, proof, commandEnv());
}

describe('F-01: a rejected send outside the opening brief is a session refusal, never a dead loop or a hung step', () => {
  it('F-01 reminder: the reminder send rejects — that session is ended (tree), session-refused 1/3 names send-undelivered and the cause, the same step opens a new session and the loop runs on', async () => {
    let rejected = 0;
    const { notes, note } = noted();
    const s = await stand(FEATURE, {
      model: { 'work:0': 'silent' },
      note,
      sendRejects: ({ cmdId }) =>
        cmdId.startsWith('remind:') && rejected++ === 0 ? new Error(UNDELIVERED) : undefined,
    });
    await s.until(() => stepEnd(s, 'work') !== undefined);
    const [failed] = s.port.failedSends;
    expect(failed).toBeDefined();
    expect(s.port.ends).toContainEqual({ sessionId: failed, mode: 'tree' });
    expect(refusalDetails(s)[0]).toBe(
      `1/${SESSION_REFUSALS_CAP}: ${SEND_UNDELIVERED}: ${UNDELIVERED}`,
    );
    const opened = s.port.opened.filter((o) => o.def.id === 'work');
    expect(opened.length).toBeGreaterThanOrEqual(2);
    expect(opened[0]!.stepId).toBe(opened[1]!.stepId);
    expect(notes).not.toContain('perform.failed');
    expect(notes).not.toContain('loop.failed');
    await s.stop();
  });

  it(`F-01 reminder cap: every reminder send rejects — ${SESSION_REFUSALS_CAP} refusals in a row end the step no-outcome naming the cause (the count survives a successful reopen), the step never hangs`, async () => {
    const { notes, note } = noted();
    const s = await stand(FEATURE, {
      model: { 'work:0': 'silent' },
      note,
      sendRejects: ({ cmdId }) =>
        cmdId.startsWith('remind:') ? new Error(UNDELIVERED) : undefined,
    });
    await s.until(() => stepEnd(s, 'work') !== undefined);
    expect(refusalDetails(s).slice(0, 3)).toEqual([
      `1/3: ${SEND_UNDELIVERED}: ${UNDELIVERED}`,
      `2/3: ${SEND_UNDELIVERED}: ${UNDELIVERED}`,
      `3/3: ${SEND_UNDELIVERED}: ${UNDELIVERED}`,
    ]);
    expect(stepEnd(s, 'work')).toEqual(
      expect.objectContaining({
        outcome: 'failed',
        reason: `no-outcome: session refused 3 times: ${SEND_UNDELIVERED}: ${UNDELIVERED}`,
      }),
    );
    expect(notes).not.toContain('loop.failed');
    await s.stop();
  });

  it('F-57 reminder, then a refused reopen: the count keeps its after-open mark, so the next successful open does not reset it — the third refusal ends the step', async () => {
    const OPEN_REFUSED = { reason: 'session road refused: launch failed: spawn ENOENT' };
    let rejected = 0;
    const script: Script = {
      model: { 'work:0': 'silent' },
      openRefuses: [],
      sendRejects: ({ cmdId }) => {
        if (!cmdId.startsWith('remind:')) return undefined;
        // Первый отказ напоминания — следующее открытие той же ступени тоже отказывает.
        if (rejected++ === 0) script.openRefuses!.push(OPEN_REFUSED);
        return new Error(UNDELIVERED);
      },
    };
    const s = await stand(FEATURE, script);
    await s.until(() => stepEnd(s, 'work') !== undefined);
    expect(refusalDetails(s)).toEqual([
      `1/3: ${SEND_UNDELIVERED}: ${UNDELIVERED}`,
      `2/3: ${OPEN_REFUSED.reason}`,
      `3/3: ${SEND_UNDELIVERED}: ${UNDELIVERED}`,
    ]);
    expect(stepEnd(s, 'work')?.outcome).toBe('failed');
    await s.stop();
  });

  it('F-01 human word: the delivery of a human word rejects — the loop does not die (no loop.failed), the session is ended (tree), session-refused is journaled and the NEW session delivers the word', async () => {
    let rejected = 0;
    const { notes, note } = noted();
    const s = await stand(CHAT, {
      model: { 'chat:0': 'silent' },
      note,
      sendRejects: ({ origin }) =>
        origin === 'human' && rejected++ === 0 ? new Error(UNDELIVERED) : undefined,
    });
    await s.until(() => s.port.sessions.size === 1);
    const stepId = Object.keys(s.task.state.steps)[0]!;
    const [first] = [...s.port.sessions.keys()];
    s.port.turnEnd(stepId);
    s.run.wake();
    const msg = await command(s, 'message-to-step', { stepId, text: 'second turn' });
    expect(msg).toMatchObject({ status: 'applied' });
    s.run.wake();
    await s.until(() => s.port.sessions.size === 2);
    const second = [...s.port.sessions.entries()].find(([id]) => id !== first)![1];
    await s.until(() => second.sends.some((m) => m.text.endsWith('second turn')));
    expect(s.port.ends).toContainEqual({ sessionId: first, mode: 'tree' });
    expect(refusalDetails(s)).toEqual([`1/3: ${SEND_UNDELIVERED}: ${UNDELIVERED}`]);
    expect(notes).not.toContain('loop.failed');
    expect(notes).not.toContain('perform.failed');
    await s.stop();
  });

  it('F-19 human word, end rejects too: the tree stop of the refused session rejects as well — the loop still lives (no loop.failed), the failed stop is noted, session-refused 1/3 is journaled and the NEW session delivers the word', async () => {
    let rejected = 0;
    const { notes, endFailed, note } = noted();
    const script: Script = {
      model: { 'chat:0': 'silent' },
      note,
      sendRejects: ({ origin }) =>
        origin === 'human' && rejected++ === 0 ? new Error(UNDELIVERED) : undefined,
    };
    const s = await stand(CHAT, script);
    await s.until(() => s.port.sessions.size === 1);
    const stepId = Object.keys(s.task.state.steps)[0]!;
    const [first] = [...s.port.sessions.keys()];
    s.port.turnEnd(stepId);
    s.run.wake();
    script.endRejects = new Error('tree stop failed');
    const msg = await command(s, 'message-to-step', { stepId, text: 'second turn' });
    expect(msg).toMatchObject({ status: 'applied' });
    s.run.wake();
    await s.until(() => s.port.sessions.size === 2);
    const second = [...s.port.sessions.entries()].find(([id]) => id !== first)![1];
    await s.until(() => second.sends.some((m) => m.text.endsWith('second turn')));
    expect(s.port.ends).toContainEqual({ sessionId: first, mode: 'tree' });
    expect(script.endRejects).toBeUndefined();
    expect(endFailed).toEqual(['tree stop failed']);
    expect(refusalDetails(s)).toEqual([`1/3: ${SEND_UNDELIVERED}: ${UNDELIVERED}`]);
    expect(notes).not.toContain('loop.failed');
    expect(notes).not.toContain('perform.failed');
    await s.stop();
  });

  it('F-19 reminder, end rejects too: a rejected reminder whose tree stop also rejects is still a session refusal — no perform.failed, the step reopens', async () => {
    let rejected = 0;
    const { notes, endFailed, note } = noted();
    const script: Script = {
      model: { 'work:0': 'silent' },
      note,
      sendRejects: ({ cmdId }) => {
        if (!cmdId.startsWith('remind:') || rejected++ !== 0) return undefined;
        script.endRejects = new Error('tree stop failed');
        return new Error(UNDELIVERED);
      },
    };
    const s = await stand(FEATURE, script);
    await s.until(() => stepEnd(s, 'work') !== undefined);
    expect(endFailed).toEqual(['tree stop failed']);
    expect(refusalDetails(s)[0]).toBe(
      `1/${SESSION_REFUSALS_CAP}: ${SEND_UNDELIVERED}: ${UNDELIVERED}`,
    );
    expect(s.port.opened.filter((o) => o.def.id === 'work').length).toBeGreaterThanOrEqual(2);
    expect(notes).not.toContain('perform.failed');
    expect(notes).not.toContain('loop.failed');
    await s.stop();
  });

  it('F-01 keep-warm: a rejected keep-warm word is noted, the session stays and is not stuck in `warming` — the next tick pings it again and that ping goes through', async () => {
    let rejected = 0;
    const { notes, warmFailed, note } = noted();
    const long = `${UNDELIVERED} ${'k'.repeat(400)}`;
    const economy: RunEconomy = {
      windows: () => [],
      keepWarmTickMs: 10,
      keepWarm: (_t, idle) =>
        idle.map((i) => ({
          sessionId: i.sessionId,
          word: 'WARM',
          reasons: ['cache age'],
          numbers: { ageMs: 1 },
        })),
    };
    const s = await stand(CHAT, {
      model: { 'chat:0': 'hold' },
      note,
      economy,
      sendRejects: ({ cmdId }) =>
        cmdId.startsWith('keep-warm:') && rejected++ === 0 ? new Error(long) : undefined,
    });
    await s.until(() => s.port.sessions.size === 1);
    const stepId = Object.keys(s.task.state.steps)[0]!;
    const [id, sess] = [...s.port.sessions.entries()][0]!;
    s.port.turnEnd(stepId);
    await s.until(() => sess.sends.some((m) => m.text === 'WARM'));
    expect(warmFailed).toEqual([long.slice(0, UNDELIVERED_TEXT_MAX)]);
    expect(s.port.failedSends).toEqual([id]);
    expect(s.port.ends).toEqual([]);
    expect(refusalDetails(s)).toEqual([]);
    expect(notes).not.toContain('loop.failed');
    await s.stop();
  });

  it('F-01 near-miss: the same sends all go through — no refusal, no session ended before the step is done', async () => {
    const { notes, note } = noted();
    const s = await stand(FEATURE, { model: { 'work:0': 'silent' }, note });
    await s.until(() => stepEnd(s, 'work') !== undefined);
    expect(refusalDetails(s)).toEqual([]);
    expect(s.port.failedSends).toEqual([]);
    expect(notes).not.toContain('loop.failed');
    await s.stop();
  });
});

describe('F-59: the other ways out of a rejected live send — stop crossing it, the session gone meanwhile, no scenario', () => {
  /**
   * Чат с открытой сессией, чьё следующее слово человека висит в отправке, пока тест его не отвергнет:
   * за это время тест меняет то, что ветка отказа читает (остановка, `live`, сценарий).
   */
  async function heldHumanSend(extra: Partial<Script> = {}) {
    const notes: { event: string; data: Record<string, unknown> }[] = [];
    let reject: ((err: Error) => void) | null = null;
    const script: Script = {
      model: { 'chat:0': 'silent' },
      sendFails: [],
      note: (event, data) => notes.push({ event, data }),
      ...extra,
    };
    const s = await stand(CHAT, script);
    await s.until(() => s.port.sessions.size === 1);
    const stepId = Object.keys(s.task.state.steps)[0]!;
    const [first] = [...s.port.sessions.keys()] as [string];
    script.sendFails!.push(
      () =>
        new Promise<void>((_, rej) => {
          reject = rej;
        }),
    );
    s.port.turnEnd(stepId);
    s.run.wake();
    await command(s, 'message-to-step', { stepId, text: 'second turn' });
    s.run.wake();
    await s.until(() => reject !== null);
    const events = () => notes.map((n) => n.event);
    return { s, stepId, first, script, notes, events, reject: (err: Error) => reject!(err) };
  }

  it('F-59 stop crossing: the core stops while the word is in flight and the send then rejects — the refusal is not judged: no session-refused, the session is not ended (the next core reattaches it), and a normal stop writes no loop.failed', async () => {
    const { s, first, events, reject } = await heldHumanSend();
    const stopping = s.run.stop('keep');
    reject(new Error(UNDELIVERED));
    await stopping;
    expect(refusalDetails(s)).toEqual([]);
    expect(s.port.ends.filter((e) => e.sessionId === first)).toEqual([]);
    expect(events()).not.toContain('loop.failed');
    expect(events()).not.toContain('perform.failed');
    s.task.close();
  });

  it('F-59 no scenario: the scenario the task points at is gone when the send rejects — the session is ended (tree) through the guarded stop (its own refusal only noted, the loop lives) and the refusal is only noted (no journal row without a scenario)', async () => {
    const { s, first, script, notes, events, reject } = await heldHumanSend();
    // Снятие тоже отказывает: охрана `endOpened` держит цикл, сбой назван заметкой (F-57 r3).
    script.endRejects = new Error(`tree stop failed ${'w'.repeat(400)}`);
    s.task.append({
      kind: 'scenario.edited',
      actor: 'core',
      data: {
        cmdId: newId(),
        from: CHAT,
        to: { id: 'chat', version: 99 },
        diff: {},
        applyNow: false,
      },
    });
    reject(new Error(UNDELIVERED));
    await s.until(() => events().includes('session.refused'));
    expect(s.port.ends).toContainEqual({ sessionId: first, mode: 'tree' });
    expect(script.endRejects).toBeUndefined();
    expect(notes.filter((n) => n.event === 'session.end-failed').map((n) => n.data.reason)).toEqual(
      [`tree stop failed ${'w'.repeat(300 - 17)}`],
    );
    expect(refusalDetails(s)).toEqual([]);
    expect(events()).not.toContain('loop.failed');
    await s.stop();
  });

  it('F-59 session gone meanwhile: the step session was ended by another path while the word was in flight — the rejected send does not end it a second time, counts no refusal against it, and the loop lives', async () => {
    const { s, stepId, first, events, reject } = await heldHumanSend({
      loginState: async () => 'absent',
      // Маршрут сессии для суда входа — из её строки запуска.
      journalSessions: true,
    });
    const sess = s.port.sessions.get(first)!;
    sess.on.loginLost?.('Not logged in · Please run /login');
    sess.on.turnEnded();
    await s.until(() => s.port.ends.some((e) => e.sessionId === first));
    const judged = refusalDetails(s);
    reject(new Error(UNDELIVERED));
    await s.run.idle();
    expect(s.port.ends.filter((e) => e.sessionId === first)).toEqual([
      { sessionId: first, mode: 'tree' },
    ]);
    expect(refusalDetails(s)).toEqual(judged);
    expect(events()).toContain('send.failed-session-gone');
    expect(s.task.state.steps[stepId]?.outcome).toBeUndefined();
    expect(events()).not.toContain('loop.failed');
    expect(events()).not.toContain('perform.failed');
    await s.stop();
  });
});

describe('F-61: reasons of send failures in core notes are capped like the journal ones', () => {
  it('F-61 brief.resend-failed: a long channel message reaches the note cut to the cap', async () => {
    const long = 'y'.repeat(5000);
    const data: Record<string, unknown>[] = [];
    let armed = false;
    const s = await stand(FEATURE, {
      model: { 'intake:0': 'hold' },
      note: (event, d) => {
        if (event === 'brief.resend-failed') data.push(d);
      },
      sendRejects: ({ cmdId }) => (armed && !cmdId.includes(':') ? new Error(long) : undefined),
    });
    await s.until(() => s.port.sessions.size === 1);
    const [sessionId] = [...s.port.sessions.keys()] as [string];
    s.task.append({
      kind: 'brief.sent',
      actor: 'core',
      data: { sessionId, form: 'brief', sections: [] },
    });
    s.port.reattach = sessionId;
    armed = true;
    await s.restart();
    await s.until(() => data.length === 1);
    // Предел — литерал, а не константа ядра: смена предела должна покраснеть здесь (F-58 r3).
    expect(UNDELIVERED_TEXT_MAX).toBe(300);
    expect(data[0]?.reason).toBe('y'.repeat(300));
    await s.stop();
  });
});

describe('F-52 harness: a repeat of an already written cmdId does not take a prepared send outcome', () => {
  it('F-52 the opening resend after a restart is a dup — the prepared failure stays for the next real send, nothing is reported rejected', async () => {
    // Каждая отправка видна `sendRejects` (его зовут и для дубля) — уже ПОСЛЕ того, как подделка
    // решила, брать ли заготовленный исход: порог без часов.
    const seen: string[] = [];
    const script: Script = {
      model: { 'intake:0': 'hold' },
      sendFails: [],
      sendRejects: ({ cmdId }) => {
        seen.push(cmdId);
        return undefined;
      },
    };
    const s = await stand(FEATURE, script);
    await s.until(() => s.port.sessions.size === 1);
    const [sessionId] = [...s.port.sessions.keys()];
    const stepId = Object.keys(s.task.state.steps)[0]!;
    await s.until(() => seen.includes(stepId));
    script.sendFails!.push(() => Promise.reject(new Error(UNDELIVERED)));
    s.port.reattach = sessionId!;
    await s.restart();
    await s.until(() => s.port.reattach === null);
    await s.until(() => seen.filter((c) => c === stepId).length === 2);
    expect(script.sendFails).toHaveLength(1);
    expect(s.port.failedSends).toEqual([]);
    await s.stop();
  });
});

describe('F-14: a session reattached after a core restart keeps working when the resend of its opening fails', () => {
  async function restarted(delivered: boolean) {
    let armed = false;
    const { notes, note } = noted();
    const s = await stand(FEATURE, {
      model: { 'intake:0': 'hold' },
      note,
      sendRejects: ({ cmdId }) =>
        armed && !cmdId.includes(':') ? new Error(UNDELIVERED) : undefined,
    });
    await s.until(() => s.port.sessions.size === 1);
    const [sessionId] = [...s.port.sessions.keys()];
    if (delivered)
      s.task.append({
        kind: 'brief.sent',
        actor: 'core',
        data: { sessionId: sessionId!, form: 'brief', sections: [] },
      });
    s.port.reattach = sessionId!;
    armed = true;
    await s.restart();
    await s.until(() => s.port.reattach === null);
    await s.until(() => s.port.failedSends.length > 0);
    return { s, sessionId: sessionId!, notes };
  }

  it('F-14 resumed delivered: the opening resend rejects after a restart, its brief.sent is already in the journal — the session is NOT ended, no refusal, the step finishes on it', async () => {
    const { s, sessionId, notes } = await restarted(true);
    // Заметка пишется в той же ветке, где иначе было бы снятие и отказ: порог без часов.
    await s.until(() => notes.includes('brief.resend-failed'));
    expect(s.port.ends).toEqual([]);
    expect(refusalDetails(s)).toEqual([]);
    expect(notes).toContain('brief.resend-failed');
    expect(s.port.sessions.size).toBe(1);
    const [stepId] = Object.keys(s.task.state.steps);
    s.port.act(stepId!, 'claim');
    await s.run.idle();
    expect(s.task.state.steps[stepId!]?.outcome).toBe('done');
    expect(s.port.sessions.get(sessionId)).toBeDefined();
    await s.stop();
  });

  it('F-14 near-miss: the same reject with NO brief.sent for that session (delivery unproven) — the session is ended (tree) and the step retries on a new one, as for any undelivered opening', async () => {
    const { s, sessionId } = await restarted(false);
    await s.until(() => refusalDetails(s).length > 0);
    expect(s.port.ends).toContainEqual({ sessionId, mode: 'tree' });
    expect(refusalDetails(s)[0]).toMatch(/^1\/3: brief-undelivered: /);
    await s.stop();
  });
});

describe('F-18: the delta opening of a session reattached after a restart reaches the model under its own command id', () => {
  /**
   * Экономика как настоящая: бриф сессии без `brief.sent`, дельта — сессии, чья вводная уже дошла.
   * Подделка порта отбрасывает повтор cmdId так же, как хост (`applied` → `dup`, в stdin ничего).
   */
  function deltaEconomy(delivered: string[]): RunEconomy {
    return {
      windows: () => [],
      opening: async (task, _s, sessionId) => {
        const known = task.state.sent[sessionId];
        if (!known) return 'BRIEF first';
        return `DELTA ${Object.keys(known).join(',')}`;
      },
      openingDelivered: (task, _s, sessionId, ok) => {
        delivered.push(`${Object.hasOwn(task.state.sent, sessionId) ? 'resumed' : 'first'}:${ok}`);
      },
    };
  }
  const briefSent = (s: Stand, sessionId: string, id: string) =>
    s.task.append({
      kind: 'brief.sent',
      actor: 'core',
      data: { sessionId, form: 'brief', sections: [{ id, sha256: 'a'.repeat(64), bytes: 1 }] },
    });

  it('F-18 resumed delta: after a restart the delta is written to the CLI (not swallowed as a dup of the step key) and only then reported delivered; a second restart with nothing new delivered does not send it twice, a newly delivered section gives a new delta', async () => {
    const delivered: string[] = [];
    const s = await stand(FEATURE, {
      model: { 'intake:0': 'hold' },
      economy: deltaEconomy(delivered),
    });
    await s.until(() => s.port.sessions.size === 1);
    const [sessionId] = [...s.port.sessions.keys()] as [string];
    const sends = () => s.port.sessions.get(sessionId)!.sends.map((m) => m.text);
    await s.until(() => delivered.length === 1);
    briefSent(s, sessionId, 'goal');
    const reattach = async (count: number) => {
      s.port.reattach = sessionId;
      await s.restart();
      await s.until(() => s.port.reattach === null);
      await s.until(() => delivered.length === count);
    };
    await reattach(2);
    expect(sends()).toEqual(['BRIEF first', 'DELTA goal']);
    expect(delivered).toEqual(['first:true', 'resumed:true']);
    // Тот же набор доставленного — тот же ключ: дельта, уже записанная хостом, второй раз не идёт.
    await reattach(3);
    expect(sends()).toEqual(['BRIEF first', 'DELTA goal']);
    // Доставлена новая секция — новый набор, новый ключ: следующая дельта доходит.
    briefSent(s, sessionId, 'notes');
    await reattach(4);
    expect(sends()).toEqual(['BRIEF first', 'DELTA goal', 'DELTA goal,notes']);
    await s.stop();
  });
});
