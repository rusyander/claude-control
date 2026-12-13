import { randomUUID } from 'node:crypto';
import { appendFileSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { waitFor } from '../../platform/__fixtures__/harness.ts';
import type { AdapterEvent } from '../adapter.types.ts';
import type { AttachOutcome, HostConnection } from '../../session-host/client.ts';
import { sessionFile } from '../../session-host/protocol.ts';
import type { SdkRule } from './normalise.ts';
import { appendIoRecord, readIoRecord } from './io-record.ts';
import { SdkSession } from './session.ts';

/**
 * D4 (прогон 20.11), сторона насоса: подключение к хосту сеанса для СВЕЖЕЙ отправки не удалось
 * (ответ hello не пришёл за 5 с под остановками цикла событий — `unknown`). Раньше отправка
 * снималась с очереди и отказывала с первого раза — вводная пропадала, хотя хост был жив; путь
 * повтора прежнего ядра её держал. Теперь отправка остаётся в очереди и подключение повторяется
 * ограниченное число раз; доказанно кончившийся сеанс (`lost`, `exited`) отказывает сразу.
 * Подменена только граница — исход подключения к хосту и сам канал; насос настоящий.
 */

const attaches: string[] = [];
/**
 * `hang` — подключение повисло: ответа нет, пока тест его не отпустит (`release`), потом приходит
 * живой (поздний) канал, и хост сбрасывает канал повтора. `hang-replaced` — так же, но хост принял
 * опоздавшего раньше повтора и уже сбросил его (канал закрыт с той стороны), канал повтора жив.
 * `slow-live` и `slow-unknown` — живой канал или неудача, когда тест отпустит подключение.
 */
let script: (AttachOutcome['state'] | 'hang' | 'hang-replaced' | 'slow-unknown' | 'slow-live')[] =
  [];
const written: string[] = [];
/** Сколько следующих записей в хост падает обрывом канала (не отказом хоста). */
let writeBreaks = 0;
let lateClosed = 0;
/** Хост принял опоздавшее подключение и сбросил прежнего клиента (`host.ts`: клиент один). */
let hostDead = false;
/** Записи насоса в канал, который хост уже сбросил (F-13): правка F-04 держит их на нуле. */
let deadWrites = 0;
/** Сколько раз насос закрыл живой канал `host`. */
let hostClosed = 0;
/**
 * Повисшие подключения ждут теста, а не таймера: под нагрузкой процессора таймер в 400 мс
 * срабатывал раньше, чем насос успевал разобрать тайм-аут, и порядок событий менялся.
 */
let held: (() => void)[] = [];
const hold = (): Promise<void> => new Promise((done) => held.push(done));
/** Отпускает все повисшие подключения и ждёт, пока насос разберёт их ответ. */
async function release(handled: () => boolean): Promise<void> {
  for (const done of held.splice(0)) done();
  await waitFor(() => (handled() ? true : undefined), 10_000, 'late attach handled');
}
/** Ждёт, пока насос начнёт подключение номер `n`. */
const attachStarted = (n: number): Promise<true> =>
  waitFor(() => (attaches.length >= n ? true : undefined), 10_000, `attach #${n}`);
/** Пауза для проверок «ничего больше не случилось»: под нагрузкой они слабее, но не краснеют. */
const settle = (): Promise<void> => new Promise((done) => setTimeout(done, 100));
/** Запись в хост, пока не отпущена, висит (канал отвечает не сразу): `gated` — она уже началась. */
let writeGate: (() => Promise<void>) | null = null;
let gated = false;
const host = {
  send: async (cmdId: string): Promise<{ dup: boolean }> => {
    if (writeGate) {
      gated = true;
      await writeGate();
    }
    if (hostDead) {
      deadWrites += 1;
      throw new Error('channel closed');
    }
    if (writeBreaks > 0) {
      writeBreaks -= 1;
      throw new Error('channel closed');
    }
    written.push(cmdId);
    return { dup: false };
  },
  close: () => {
    hostClosed += 1;
  },
  /** Как у настоящего канала: хост сбросил его ради опоздавшего — он закрыт с той стороны. */
  get isGone(): boolean {
    return hostDead;
  },
} as unknown as HostConnection;
const lateSend = async (cmdId: string): Promise<{ dup: boolean }> => {
  written.push(`late:${cmdId}`);
  return { dup: false };
};
const lateHost = {
  send: lateSend,
  close: () => {
    lateClosed += 1;
  },
} as unknown as HostConnection;
/**
 * Опоздавший канал, который хост уже сбросил сам. К приходу ответа `isGone` у него `false`, как у
 * настоящего канала: приветствие читается раньше закрытия с той стороны (F-14 r3).
 */
const replacedHost = {
  send: lateSend,
  close: () => {
    lateClosed += 1;
  },
  isGone: false,
} as unknown as HostConnection;

vi.mock('../../session-host/client.ts', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../session-host/client.ts')>();
  return {
    ...real,
    attachSession: async (): Promise<AttachOutcome> => {
      const state = script.shift() ?? 'live';
      attaches.push(state);
      if (state === 'hang') {
        await hold();
        hostDead = true;
        return { state: 'live', session: lateHost } as AttachOutcome;
      }
      if (state === 'hang-replaced') {
        await hold();
        return { state: 'live', session: replacedHost } as AttachOutcome;
      }
      if (state === 'slow-live') {
        await hold();
        hostDead = false;
        return { state: 'live', session: host } as AttachOutcome;
      }
      // Подключение идёт, пока тест его не отпустит, и кончается неудачей: отправка ждёт его.
      if (state === 'slow-unknown') {
        await hold();
        return { state: 'unknown', reason: 'channel: hello timeout' };
      }
      if (state === 'live') {
        hostDead = false;
        return { state, session: host } as AttachOutcome;
      }
      if (state === 'unknown') return { state, reason: 'channel: hello timeout' };
      return { state } as AttachOutcome;
    },
  };
});

const opened: SdkSession[] = [];
afterEach(() => {
  for (const s of opened.splice(0)) s.close();
  attaches.length = 0;
  written.length = 0;
  script = [];
  writeBreaks = 0;
  lateClosed = 0;
  hostDead = false;
  deadWrites = 0;
  hostClosed = 0;
  writeGate = null;
  gated = false;
  // Не отпускаются: поздний ответ закрытого насоса иначе дописал бы счётчики следующего теста.
  held = [];
});

const ECHO: SdkRule = {
  echo: true,
  mapPermission: (raw) => ({ action: 'exec', target: raw.tool, tool: raw.tool, display: raw.tool }),
};

/** CLI без эха: следующая отправка — только когда ожиданий хода не осталось (F-38). */
const NO_ECHO: SdkRule = { ...ECHO, echo: false };

function open(
  tries: number,
  extra: { timeoutMs?: number; resend?: string[]; rule?: SdkRule } = {},
): { s: SdkSession; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), 'sdk-session-connect-'));
  writeFileSync(sessionFile(dir, 'stdout'), '');
  // Отправки прежнего ядра без ack хоста: насос с `resume` шлёт их первыми, тем же cmdId.
  for (const cmdId of extra.resend ?? [])
    appendIoRecord(dir, { t: 'send', cmdId, uuid: randomUUID(), at: 0, data: `${cmdId}\n` });
  const s = new SdkSession(dir, extra.rule ?? ECHO, {
    pollMs: 10,
    sendConnect: {
      tries,
      gapMs: 20,
      ...(extra.timeoutMs !== undefined ? { timeoutMs: extra.timeoutMs } : {}),
    },
    ...(extra.resend ? { resume: true } : {}),
  });
  opened.push(s);
  return { s, dir };
}

/** События потока насоса, пока он открыт. */
function eventsOf(s: SdkSession): AdapterEvent[] {
  const got: AdapterEvent[] = [];
  void (async () => {
    for await (const event of s.events()) got.push(event);
  })();
  return got;
}

const within = <T>(p: Promise<T>, ms = 3_000): Promise<T | 'stuck'> =>
  Promise.race([p, new Promise<'stuck'>((done) => setTimeout(() => done('stuck'), ms))]);

describe('D4 sdk-stream session pump — a fresh send whose host connect fails', () => {
  it('D4 connect retry: one failed attach (unknown) keeps the fresh send queued — the next attach delivers it, written once, recorded send + ack', async () => {
    script = ['unknown'];
    const { s, dir } = open(3);
    const outcome = await within(s.send('brief-1', 'the brief'));
    expect(outcome).toEqual({ dup: false });
    expect(attaches).toEqual(['unknown', 'live']);
    expect(written).toEqual(['brief-1']);
    const record = readIoRecord(dir);
    expect(record.sends.map((x) => [x.cmdId, x.acked])).toEqual([['brief-1', true]]);
  });

  it('D4 connect retry bound: attach never succeeds — the send fails after exactly `tries` attaches, the error names the state, its reason and the attempts; nothing written, no send recorded', async () => {
    script = ['unknown', 'unknown', 'unknown', 'unknown', 'unknown'];
    const { s, dir } = open(3);
    const sent = s.send('brief-2', 'the brief');
    await expect(within(sent)).rejects.toThrow(
      /^session not live: unknown \(channel: hello timeout\); connect attempt 3\/3$/,
    );
    expect(attaches).toEqual(['unknown', 'unknown', 'unknown']);
    expect(written).toEqual([]);
    expect(readIoRecord(dir).sends).toEqual([]);
  });

  it('D4 connect near-miss: a session proven ended (lost) is not retried — the send fails on the first attach', async () => {
    script = ['lost', 'live'];
    const { s } = open(3);
    await expect(within(s.send('brief-3', 'the brief'))).rejects.toThrow(
      /^session not live: lost; connect attempt 1\/3$/,
    );
    expect(attaches).toEqual(['lost']);
    expect(written).toEqual([]);
  });
});

describe('D4 residual: a send of the previous core (resend) whose host connect or write fails', () => {
  it('D4 resend connect retry: one failed attach keeps the resend first — the next attach writes it once under its own cmdId, ack recorded, the conductor asking that cmdId gets the dup', async () => {
    script = ['unknown'];
    const { s, dir } = open(3, { resend: ['old-1'] });
    expect(await within(s.send('old-1', 'ignored'))).toEqual({ dup: true });
    expect(attaches).toEqual(['unknown', 'live']);
    expect(written).toEqual(['old-1']);
    expect(readIoRecord(dir).sends.map((x) => [x.cmdId, x.acked])).toEqual([['old-1', true]]);
  });

  it('D4 resend connect bound: attach never succeeds — the resend fails after exactly `tries` attaches spaced by the doubling gap (no endless retry every tick), the conductor asking that cmdId gets the failure, the stream names it; its turn wait is dropped, so a fresh send behind it on a CLI without echo still goes out', async () => {
    script = ['unknown', 'unknown', 'unknown'];
    const { s } = open(3, { resend: ['old-2'], rule: NO_ECHO });
    const events = eventsOf(s);
    const started = Date.now();
    const fresh = s.send('fresh-2', 'next');
    await expect(within(s.send('old-2', 'ignored'))).rejects.toThrow(
      /^session not live: unknown \(channel: hello timeout\); connect attempt 3\/3$/,
    );
    // Паузы 20 + 40 мс между тремя подключениями: повтор не каждым тактом (10 мс — три подключения
    // уложились бы в ~20 мс). Нижняя граница с запасом на шаг часов Windows (~15 мс), не вплотную к 60.
    expect(Date.now() - started).toBeGreaterThanOrEqual(45);
    expect(await within(fresh)).toEqual({ dup: false });
    expect(attaches).toEqual(['unknown', 'unknown', 'unknown', 'live']);
    expect(written).toEqual(['fresh-2']);
    expect(events.filter((e) => e.type === 'error')).toEqual([
      {
        type: 'error',
        code: 'protocol',
        detail:
          'resend old-2 of the previous core not delivered: session not live: unknown (channel: hello timeout)',
      },
    ]);
  });

  it('D4 resend write retry: a broken channel on the write (not a host refusal) reconnects and writes again, bounded — one break then delivery; endless breaks fail after `tries` writes', async () => {
    writeBreaks = 1;
    const ok = open(3, { resend: ['old-3'] });
    expect(await within(ok.s.send('old-3', 'ignored'))).toEqual({ dup: true });
    expect(written).toEqual(['old-3']);
    expect(attaches).toEqual(['live', 'live']);
    writeBreaks = 99;
    const broken = open(2, { resend: ['old-4'] });
    await expect(within(broken.s.send('old-4', 'ignored'))).rejects.toThrow(
      /^channel closed; write attempt 2\/2$/,
    );
    expect(written).toEqual(['old-3']);
  });

  it('D4 resend near-miss: a session proven ended (exited) is not retried — the resend fails on the first attach', async () => {
    script = ['exited', 'live'];
    const { s } = open(3, { resend: ['old-5'] });
    await expect(within(s.send('old-5', 'ignored'))).rejects.toThrow(
      /^session not live: exited; connect attempt 1\/3$/,
    );
    expect(attaches).toEqual(['exited']);
  });
});

describe('D4 residual: a host connect that HANGS (no answer, no reject)', () => {
  it('D4 connect timeout: a hung attach fails after timeoutMs like a refused connect — the next attach delivers the send; the late channel of the hung attach is closed, never used', async () => {
    script = ['hang'];
    const { s } = open(3, { timeoutMs: 50 });
    expect(await within(s.send('brief-h', 'the brief'))).toEqual({ dup: false });
    // Отправка дошла, пока повисшее подключение ещё не ответило: насос его не ждал.
    expect(held).toHaveLength(1);
    expect(attaches).toEqual(['hang', 'live']);
    expect(written).toEqual(['brief-h']);
    await release(() => lateClosed === 1);
    await settle();
    expect(lateClosed).toBe(1);
    expect(written).toEqual(['brief-h']);
  });

  it('D4 connect timeout bound: every attach hangs — the send fails after `tries` timed-out attaches, the error names the timeout', async () => {
    script = ['hang', 'hang'];
    const { s } = open(2, { timeoutMs: 50 });
    await expect(within(s.send('brief-hb', 'the brief'))).rejects.toThrow(
      /^session not live: unknown \(host connect timed out after 50 ms\); connect attempt 2\/2$/,
    );
    expect(written).toEqual([]);
    // Опоздавшие каналы обоих подключений приходят позже — закрыты, не взяты.
    await release(() => lateClosed === 2);
    await settle();
    expect(lateClosed).toBe(2);
    expect(written).toEqual([]);
  });

  it('D4 connect timeout near-miss: an attach that answers within the timeout is used as is — no second attach', async () => {
    script = ['live'];
    const { s } = open(3, { timeoutMs: 1_000 });
    expect(await within(s.send('brief-ok', 'the brief'))).toEqual({ dup: false });
    expect(attaches).toEqual(['live']);
    expect(lateClosed).toBe(0);
  });

  it('F-04 late attach: the hung attach reaches the host AFTER the retry (the host drops the retry channel) — the pump forgets the dead channel, the next send reconnects and is delivered, not refused on the closed channel', async () => {
    script = ['hang', 'live'];
    const { s } = open(3, { timeoutMs: 50 });
    expect(await within(s.send('b1', 'one'))).toEqual({ dup: false });
    await release(() => lateClosed === 1);
    expect(await within(s.send('b2', 'two'))).toEqual({ dup: false });
    expect(attaches).toEqual(['hang', 'live', 'live']);
    expect(written).toEqual(['b1', 'b2']);
    // Без сброса канала вторая отправка сперва писала бы в мёртвый канал, а доставку ей вернул бы
    // только повтор записи F-05 — итог тот же, поэтому держит правку именно этот счётчик (F-13).
    expect(deadWrites).toBe(0);
  });

  it('F-44 late attach the host had already replaced (it accepted the late hello BEFORE the retry, then dropped it for the retry): the retry channel is alive and kept — the next send goes over it, no third attach', async () => {
    script = ['hang-replaced', 'live'];
    const { s } = open(3, { timeoutMs: 50 });
    expect(await within(s.send('b1', 'one'))).toEqual({ dup: false });
    await release(() => lateClosed === 1);
    expect(await within(s.send('b2', 'two'))).toEqual({ dup: false });
    expect(attaches).toEqual(['hang-replaced', 'live']);
    expect(written).toEqual(['b1', 'b2']);
    expect(hostClosed).toBe(0);
  });

  it('F-14 close during a connect that then SUCCEEDS: the send already refused by close never reaches the CLI — nothing written to the host, no send in the input record, the late channel closed, not kept', async () => {
    script = ['slow-live'];
    const { s, dir } = open(3);
    const sent = s.send('c3', 'x');
    await attachStarted(1);
    s.close();
    await expect(within(sent)).rejects.toThrow(/session closed/);
    await release(() => hostClosed === 1);
    await settle();
    expect(attaches).toEqual(['slow-live']);
    expect(written).toEqual([]);
    expect(readIoRecord(dir).sends).toEqual([]);
    expect(hostClosed).toBe(1);
  });

  it('F-14 the CLI exits while a fresh send connects and the connect then SUCCEEDS: the send is refused `session ended`, nothing written, no send in the input record, the late channel closed, not kept', async () => {
    script = ['slow-live'];
    const { s, dir } = open(3);
    const sent = s.send('c-exit', 'x');
    await attachStarted(1);
    writeFileSync(sessionFile(dir, 'exit'), JSON.stringify({ code: 0 }));
    await expect(within(sent)).rejects.toThrow(/session ended/);
    await release(() => hostClosed === 1);
    await settle();
    expect(attaches).toEqual(['slow-live']);
    expect(written).toEqual([]);
    expect(readIoRecord(dir).sends).toEqual([]);
    expect(hostClosed).toBe(1);
  });

  it('F-14 the same for a resend of the previous core: closed while its connect is in flight, the connect then succeeds — the resend is not written, the conductor asking that cmdId gets the refusal', async () => {
    script = ['slow-live'];
    const { s } = open(3, { resend: ['old-c'] });
    await attachStarted(1);
    s.close();
    await expect(within(s.send('old-c', 'ignored'))).rejects.toThrow(/session closed/);
    await release(() => hostClosed === 1);
    await settle();
    expect(written).toEqual([]);
    expect(hostClosed).toBe(1);
  });

  it('F-04 near-miss: no late attach — the second send goes over the same channel, one attach in all', async () => {
    script = ['live'];
    const { s } = open(3, { timeoutMs: 1_000 });
    expect(await within(s.send('n1', 'one'))).toEqual({ dup: false });
    expect(await within(s.send('n2', 'two'))).toEqual({ dup: false });
    expect(attaches).toEqual(['live']);
  });

  it('F-27 order behind a head waiting for its retry: the second send does not overtake the first (retryAt pause) — both go out in order over the attach that follows, one failed attach in all', async () => {
    script = ['unknown'];
    const { s } = open(3);
    const first = s.send('q1', 'one');
    const second = s.send('q2', 'two');
    expect(await within(first)).toEqual({ dup: false });
    expect(await within(second)).toEqual({ dup: false });
    expect(written).toEqual(['q1', 'q2']);
    expect(attaches).toEqual(['unknown', 'live']);
  });

  it('F-27 close during a connect that then fails: the send already got its refusal, the failed attach is not retried — no second attach, nothing written', async () => {
    script = ['slow-unknown', 'live'];
    const { s } = open(3);
    const sent = s.send('c1', 'x');
    await attachStarted(1);
    s.close();
    await expect(within(sent)).rejects.toThrow(/session closed/);
    // Неудача ничего не оставляет на виду: ждётся только пауза, за которую повтор бы начался.
    await release(() => true);
    await settle();
    expect(attaches).toEqual(['slow-unknown']);
    expect(written).toEqual([]);
  });

  it('F-27 quiesce during a connect that then fails: refusal `session stopping` at once, quiesce waits the attach out, no second attach, nothing written', async () => {
    script = ['slow-unknown', 'live'];
    const { s } = open(3);
    const sent = s.send('c2', 'x');
    await attachStarted(1);
    const quiet = s.quiesce();
    let quietDone = false;
    void quiet.then(() => {
      quietDone = true;
    });
    await expect(within(sent)).rejects.toThrow(/session stopping/);
    await settle();
    // Подключение ещё не ответило — затишье его ждёт.
    expect(quietDone).toBe(false);
    await release(() => true);
    expect(await within(quiet)).not.toBe('stuck');
    await settle();
    expect(attaches).toEqual(['slow-unknown']);
    expect(written).toEqual([]);
  });

  it('F-29 a connect that is still in flight does not stop the pump reading stdout: a line that arrives meanwhile becomes an event before the attach answers, the send still goes out afterwards', async () => {
    script = ['slow-unknown', 'live'];
    const { s, dir } = open(3);
    const events = eventsOf(s);
    let settled = false;
    const sent = s.send('g1', 'word');
    void sent.then(() => {
      settled = true;
    });
    await attachStarted(1);
    appendFileSync(
      sessionFile(dir, 'stdout'),
      `${JSON.stringify({ type: 'system', subtype: 'hook_started', hook_id: 'h1', session_id: 'c' })}\n`,
    );
    // Раньше такт ждал подключение целиком: строка читалась после него. Подключение держит тест,
    // поэтому при старом порядке события нет вовсе, и ожидание краснеет.
    await waitFor(
      () => (events.some((e) => e.type === 'cli.alive') ? true : undefined),
      10_000,
      'cli.alive while the attach is held',
    );
    expect(settled).toBe(false);
    await release(() => true);
    expect(await within(sent)).toEqual({ dup: false });
    expect(written).toEqual(['g1']);
  });
});

describe('F-05 / F-12: a FRESH send whose write breaks goes the way of the resend — retried on a new channel under the same cmdId, bounded, its turn wait dropped on the final failure', () => {
  it('F-05 write retry, echo: one broken write — the fresh send is written again on a new channel and delivered, recorded once with its ack', async () => {
    writeBreaks = 1;
    const { s, dir } = open(3);
    expect(await within(s.send('f1', 'the word'))).toEqual({ dup: false });
    expect(attaches).toEqual(['live', 'live']);
    expect(written).toEqual(['f1']);
    expect(readIoRecord(dir).sends.map((x) => [x.cmdId, x.acked])).toEqual([['f1', true]]);
  });

  it('F-05 write bound, no echo: endless broken writes fail the send after exactly `tries` writes naming the attempts, and the NEXT send still goes out — the failed send no longer holds a turn wait', async () => {
    writeBreaks = 99;
    const { s } = open(3, { rule: NO_ECHO });
    const f1 = s.send('f1', 'first');
    await expect(within(f1)).rejects.toThrow(/^channel closed; write attempt 3\/3$/);
    writeBreaks = 0;
    expect(await within(s.send('f2', 'second'))).toEqual({ dup: false });
    expect(written).toEqual(['f2']);
  });

  it('F-05 near-miss: a host refusal (InputRefused) is final at once — no retry, the turn wait dropped, the next send goes out', async () => {
    const real = await vi.importActual<typeof import('../../session-host/client.ts')>(
      '../../session-host/client.ts',
    );
    const refusing = {
      send: async (cmdId: string) => {
        if (cmdId === 'r1') throw new real.InputRefused(cmdId, 'stdin closed');
        written.push(cmdId);
        return { dup: false };
      },
      close: () => undefined,
    } as unknown as HostConnection;
    script = [];
    const { s } = open(3, { rule: NO_ECHO });
    // Канал, уже открытый тем, кто прикреплял сеанс, — отказывающий хост.
    s.adopt(refusing);
    await expect(within(s.send('r1', 'first'))).rejects.toThrow(/refused by host: stdin closed/);
    expect(await within(s.send('r2', 'second'))).toEqual({ dup: false });
    expect(written).toEqual(['r2']);
    expect(attaches).toEqual([]);
  });

  it('F-30 a host refusal of a resend of the previous core: the conductor asking that cmdId gets the refusal, and the stream names it like an exhausted resend', async () => {
    const real = await vi.importActual<typeof import('../../session-host/client.ts')>(
      '../../session-host/client.ts',
    );
    const refusing = {
      send: async (cmdId: string) => {
        throw new real.InputRefused(cmdId, 'stdin closed');
      },
      close: () => undefined,
    } as unknown as HostConnection;
    const { s } = open(3, { resend: ['old-r'] });
    const events = eventsOf(s);
    s.adopt(refusing);
    await expect(within(s.send('old-r', 'ignored'))).rejects.toThrow(
      /refused by host: stdin closed/,
    );
    await new Promise((done) => setTimeout(done, 30));
    expect(events.filter((e) => e.type === 'error')).toEqual([
      {
        type: 'error',
        code: 'protocol',
        detail:
          'resend old-r of the previous core not delivered: input old-r refused by host: stdin closed',
      },
    ]);
  });

  it('F-42 a control write on the old channel that fails AFTER the pump reconnected does not close the new channel: the next send goes over it, no second attach', async () => {
    let release: () => void = () => undefined;
    const hold = new Promise<void>((done) => {
      release = done;
    });
    let oldGone = false;
    const old = {
      send: async (): Promise<{ dup: boolean }> => {
        await hold;
        throw new Error('channel closed');
      },
      close: () => {
        oldGone = true;
      },
      get isGone() {
        return oldGone;
      },
    } as unknown as HostConnection;
    const { s } = open(3);
    s.adopt(old);
    const model = s.setModel('m1', 'sonnet', 3_000);
    await new Promise((done) => setTimeout(done, 20));
    // Хост сбросил старый канал; отправка подключается заново и доходит по новому.
    oldGone = true;
    expect(await within(s.send('k1', 'one'))).toEqual({ dup: false });
    release();
    expect(await within(model)).toEqual({ ok: false, reason: 'not written: channel closed' });
    expect(hostClosed).toBe(0);
    expect(await within(s.send('k2', 'two'))).toEqual({ dup: false });
    expect(attaches).toEqual(['live']);
    expect(written).toEqual(['k1', 'k2']);
  });

  it('F-29 the session closes while a write is in flight and the write then breaks: that send is refused, not left pending in the resend list of a closed pump', async () => {
    let release: () => void = () => undefined;
    writeGate = () =>
      new Promise<void>((done) => {
        release = done;
      });
    writeBreaks = 1;
    const { s } = open(3);
    const sent = s.send('w1', 'x');
    for (let i = 0; i < 100 && !gated; i += 1) await new Promise((done) => setTimeout(done, 10));
    expect(gated).toBe(true);
    s.close();
    release();
    await expect(within(sent)).rejects.toThrow(/channel closed/);
    expect(written).toEqual([]);
  });
});
