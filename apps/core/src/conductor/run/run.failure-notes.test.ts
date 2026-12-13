import type { Scenario } from '@agentdeck/contracts/core/scenario';
import { describe, expect, it } from 'vitest';
import type { JournalLine } from '@agentdeck/contracts/core/journal';
import { readJournalLines } from '../../journal/read-lines.ts';
import { presetStep } from '../scenario/presets.ts';
import { CONDUCTOR_ANSWERS } from '../next/answers.ts';
import { ROUTE, stand, type Script, type Stand } from './__fixtures__/run-harness.ts';
import { SESSION_REFUSALS_CAP, SESSION_REFUSED_SIGNAL } from './perform.ts';
import { sentDigest, SEND_UNDELIVERED, UNDELIVERED_TEXT_MAX } from './run.ts';
import type { RunEconomy } from './run.types.ts';

/**
 * Заметки ядра о своих сбоях (`deps.note`) несут причину как текст сообщения, не длиннее предела, —
 * как причины отказов (F-58): сырой `String(err)` уносил в core.jsonl префикс `Error:` и весь текст
 * сбоя. Здесь по сбою на каждую такую заметку цикла исполнителя; плюс отпечаток доставленных секций
 * и сброс счёта отказов отправок. Мутанты `mustfail` (23.11.2026) каждую из этих строк оставляли
 * зелёной.
 * Настоящие: цикл исполнителя, журнал, `decideNext`; подделаны сессия модели (`FakePort`) и сам
 * сбой — выброс из порта экономики, крючка, входа или записи журнала.
 *
 * @covers conductor/run/run.ts
 */

const FEATURE = { id: 'feature', version: 1 };
const CHAT = { id: 'chat', version: 1 };
const WORK: Scenario = {
  id: 'failure-notes',
  version: 1,
  title: 't',
  steps: [presetStep('work', 'work', 'Работа', [])],
};
const EST: Scenario = {
  id: 'failure-notes-estimate',
  version: 1,
  title: 't',
  steps: [
    presetStep('recon', 'research', 'Разведка', []),
    presetStep('intake', 'intake', 'Разбор запроса', ['recon']),
    presetStep('plan', 'plan', 'План', ['intake']),
  ],
};

/** Сбой с длинным текстом: срез до предела виден, `String(err)` с префиксом `Error:` — тоже. */
const longOf = (tag: string): string => `${tag} ${'z'.repeat(UNDELIVERED_TEXT_MAX * 2)}`;
const cutOf = (tag: string): string => longOf(tag).slice(0, UNDELIVERED_TEXT_MAX);

type Note = { event: string; data: Record<string, unknown> };
const collect = (): { notes: Note[]; note: NonNullable<Script['note']> } => {
  const notes: Note[] = [];
  return { notes, note: (event, data) => notes.push({ event, data }) };
};
const noteOf = (notes: Note[], event: string): Note | undefined =>
  notes.find((n) => n.event === event);

describe('sentDigest', () => {
  it('does not depend on the order of the keys', () => {
    expect(sentDigest({ a: '1', b: '2', c: '3' })).toBe(sentDigest({ c: '3', a: '1', b: '2' }));
  });

  it('changes with the section sha and with the section id', () => {
    const base = sentDigest({ a: '1', b: '2' });
    expect(sentDigest({ a: '1', b: '3' })).not.toBe(base);
    expect(sentDigest({ a: '1', c: '2' })).not.toBe(base);
    expect(sentDigest({ a: '1' })).not.toBe(base);
  });

  it('keeps the pairs apart: the same characters split differently give another digest', () => {
    expect(sentDigest({ ab: 'c' })).not.toBe(sentDigest({ a: 'bc' }));
    expect(sentDigest({ a: '1', b: '2' })).not.toBe(sentDigest({ a: '1b=2' }));
  });

  it('is sixteen hex characters', () => {
    expect(sentDigest({ a: '1' })).toMatch(/^[0-9a-f]{16}$/);
    expect(sentDigest({})).toMatch(/^[0-9a-f]{16}$/);
  });
});

describe('the causes in core notes are the bare message, cut to the shared limit', () => {
  it('loop.failed: a throw out of the loop body', async () => {
    const { notes, note } = collect();
    const economy: RunEconomy = {
      windows: () => [],
      contour: () => {
        throw new Error(longOf('contour'));
      },
    };
    const s = await stand(FEATURE, { note, economy });
    await s.until(() => noteOf(notes, 'loop.failed') !== undefined);
    expect(noteOf(notes, 'loop.failed')?.data.error).toBe(cutOf('contour'));
    await s.stop();
  });

  it('perform.failed: an action that throws', async () => {
    const { notes, note } = collect();
    const s = await stand(FEATURE, { note, openThrows: longOf('open') });
    await s.until(() => noteOf(notes, 'perform.failed') !== undefined);
    expect(noteOf(notes, 'perform.failed')?.data.error).toBe(cutOf('open'));
    await s.stop();
  });

  it('estimate-wait.failed: the estimate hook that throws', async () => {
    const { notes, note } = collect();
    const s = await stand(
      EST,
      { estimate: true, model: { 'recon:0': 'hold', 'intake:0': 'hold' }, note },
      [
        {
          onEstimateWait: async () => {
            throw new Error(longOf('estimate'));
          },
        },
      ],
    );
    const stepOf = (def: string) =>
      Object.entries(s.task.state.steps).find(([, r]) => r.stepDefId === def)?.[0];
    await s.until(() => s.port.sessions.size === 1);
    s.port.act(stepOf('recon')!, 'claim');
    await s.until(() => stepOf('intake') !== undefined);
    // `act` действует на уже открытую сессию шага: шаг начат строкой журнала раньше, чем открыта сессия.
    await s.until(() => [...s.port.sessions.values()].some((x) => x.stepId === stepOf('intake')));
    s.port.act(stepOf('intake')!, 'claim');
    await s.until(() => noteOf(notes, 'estimate-wait.failed') !== undefined);
    expect(noteOf(notes, 'estimate-wait.failed')?.data.error).toBe(cutOf('estimate'));
    await s.stop();
  });

  it('keep-warm.failed: the keep-warm judge that throws on a tick', async () => {
    const { notes, note } = collect();
    const economy: RunEconomy = {
      windows: () => [],
      keepWarmTickMs: 10,
      keepWarm: () => {
        throw new Error(longOf('warm'));
      },
    };
    const s = await stand(CHAT, { model: { 'chat:0': 'hold' }, note, economy });
    await s.until(() => noteOf(notes, 'keep-warm.failed') !== undefined);
    expect(noteOf(notes, 'keep-warm.failed')?.data.error).toBe(cutOf('warm'));
    await s.stop();
  });

  it('brief.journal-failed: the economy that cannot journal the delivered opening', async () => {
    const { notes, note } = collect();
    const economy: RunEconomy = {
      windows: () => [],
      openingDelivered: () => {
        throw new Error(longOf('journal'));
      },
    };
    const s = await stand(FEATURE, { model: { 'intake:0': 'hold' }, note, economy });
    await s.until(() => noteOf(notes, 'brief.journal-failed') !== undefined);
    expect(noteOf(notes, 'brief.journal-failed')?.data.reason).toBe(cutOf('journal'));
    expect(noteOf(notes, 'loop.failed')).toBeUndefined();
    await s.stop();
  });

  it('login.settle-failed: the login-lost fact that cannot be written', async () => {
    const { notes, note } = collect();
    const s = await stand(WORK, {
      model: { 'work:0': 'hold' },
      routes: [ROUTE],
      note,
      journalSessions: true,
      loginState: async () => 'absent',
    });
    await s.until(() => s.port.sessions.size === 1);
    const task = s.task as unknown as {
      append: (line: Pick<JournalLine, 'kind'>) => unknown;
    };
    const real = task.append.bind(s.task);
    task.append = (line) => {
      if (line.kind === 'route.login-lost') throw new Error(longOf('append'));
      return real(line);
    };
    const [sess] = [...s.port.sessions.values()];
    sess!.on.loginLost?.('Not logged in · Please run /login');
    sess!.on.turnEnded();
    await s.until(() => noteOf(notes, 'login.settle-failed') !== undefined);
    expect(noteOf(notes, 'login.settle-failed')?.data.reason).toBe(cutOf('append'));
    expect(CONDUCTOR_ANSWERS.login.ru.relogin).toBeDefined();
    await s.stop();
  });
});

describe('keep-warm ping that fails after the runner was stopped', () => {
  it('writes no note: the stop has already settled the session, nobody reads the late failure', async () => {
    const { notes, note } = collect();
    let reject: (err: Error) => void = () => {};
    const ack = new Promise<void>((_, rej) => {
      reject = rej;
    });
    const economy: RunEconomy = {
      windows: () => [],
      keepWarmTickMs: 10,
      keepWarm: (_t, idle) =>
        idle.map((i) => ({ sessionId: i.sessionId, word: 'WARM', reasons: [], numbers: {} })),
    };
    const s = await stand(CHAT, {
      model: { 'chat:0': 'hold' },
      note,
      economy,
      sendAck: ({ cmdId }) => (cmdId.startsWith('keep-warm:') ? ack : undefined),
    });
    await s.until(() => s.port.sessions.size === 1);
    const stepId = Object.keys(s.task.state.steps)[0]!;
    const [sess] = [...s.port.sessions.values()];
    s.port.turnEnd(stepId);
    await s.until(() => sess!.sends.some((m) => m.text === 'WARM'));
    const stopping = s.run.stop();
    reject(new Error('late ping failure'));
    await stopping;
    await new Promise((r) => setTimeout(r, 30));
    expect(notes.filter((n) => n.event === 'keep-warm.failed')).toEqual([]);
    s.task.close();
  });
});

describe('a delivered reminder restarts the count of rejected live sends', () => {
  const lines = (s: Stand) => readJournalLines(s.dir, s.taskId).lines;
  const refusals = (s: Stand) =>
    lines(s)
      .filter(
        (l) =>
          l.kind === 'signal' && (l.data as { signal: string }).signal === SESSION_REFUSED_SIGNAL,
      )
      .map((l) => (l.data as { detail: string }).detail);

  it('reminder rejected, next one delivered, third rejected: the second refusal counts from 1 again, not 2', async () => {
    // Напоминаний у шага три (по счёту `step.reminded`): отказ, доставка, отказ.
    let n = 0;
    const s = await stand(FEATURE, {
      model: { 'work:0': 'silent' },
      sendRejects: ({ cmdId }) =>
        cmdId.startsWith('remind:') && n++ !== 1 ? new Error('ack timed out') : undefined,
    });
    await s.until(() => refusals(s).length >= 2);
    const mine = (i: number) => `${i}/${SESSION_REFUSALS_CAP}: ${SEND_UNDELIVERED}: ack timed out`;
    expect(refusals(s).slice(0, 2)).toEqual([mine(1), mine(1)]);
    await s.stop();
  });
});
