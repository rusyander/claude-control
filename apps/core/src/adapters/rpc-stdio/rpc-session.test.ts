import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AttachOutcome, HostConnection } from '../../session-host/client.ts';
import { sessionFile } from '../../session-host/protocol.ts';
import { readIoRecord } from '../sdk-stream/io-record.ts';
import type { RpcDialect } from './rpc.types.ts';
import { RpcSession } from './rpc-session.ts';

/**
 * Канал хоста у насоса JSON-RPC (`rpc-session.ts`): закрытый с той стороны канал не отдаётся
 * (F-12), поздний сбой старого канала не закрывает новый (F-42), канал подключения, закончившегося
 * после закрытия сессии, не берётся и ход не пишет (F-14). Подменены только граница — исход
 * подключения к хосту и сам канал — и диалект без IO; насос настоящий.
 */

const SLOW_MS = 300;
const attaches: string[] = [];
let script: ('live' | 'slow-live')[] = [];
const written: string[] = [];
const channels: FakeChannel[] = [];

/** Канал хоста: `gone` — закрыт с той стороны, запись на нём падает, как у настоящего `HostConnection`. */
class FakeChannel {
  gone = false;
  closes = 0;
  hold: Promise<void> | null = null;
  readonly name: string;
  constructor(name: string) {
    this.name = name;
  }
  get isGone(): boolean {
    return this.gone;
  }
  async send(key: string): Promise<{ dup: boolean }> {
    if (this.hold) await this.hold;
    if (this.gone) throw new Error('host channel closed');
    written.push(`${this.name}:${key}`);
    return { dup: false };
  }
  close(): void {
    this.closes += 1;
    this.gone = true;
  }
}

vi.mock('../../session-host/client.ts', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../session-host/client.ts')>();
  return {
    ...real,
    attachSession: async (): Promise<AttachOutcome> => {
      const state = script.shift() ?? 'live';
      attaches.push(state);
      if (state === 'slow-live') await new Promise((done) => setTimeout(done, SLOW_MS));
      const channel = new FakeChannel(String.fromCharCode(65 + channels.length));
      channels.push(channel);
      return { state: 'live', session: channel as unknown as HostConnection } as AttachOutcome;
    },
  };
});

const dialect = (): RpcDialect => ({
  start: () => [],
  push: () => ({ events: [], out: [] }),
  ready: true,
  failed: null,
  turn: (text, cmdId) => ({ key: cmdId, line: text }),
  forget: () => undefined,
  retract: () => undefined,
  answer: (requestId) =>
    requestId === 'r1' ? { key: `answer:${requestId}`, line: '{}' } : undefined,
  conversationId: null,
  usage: () => [],
});

const opened: RpcSession[] = [];
afterEach(() => {
  for (const s of opened.splice(0)) s.close();
  attaches.length = 0;
  written.length = 0;
  channels.length = 0;
  script = [];
});

function open(): { s: RpcSession; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), 'rpc-session-'));
  writeFileSync(sessionFile(dir, 'stdout'), '');
  const s = new RpcSession(dir, dialect(), { pollMs: 10 });
  opened.push(s);
  return { s, dir };
}

const within = <T>(p: Promise<T>, ms = 3_000): Promise<T | 'stuck'> =>
  Promise.race([p, new Promise<'stuck'>((done) => setTimeout(() => done('stuck'), ms))]);

const pause = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

describe('rpc-stdio session pump — the host channel', () => {
  it('F-12 a channel closed from the other side (host reset, ack bound) is not reused: the next turn reconnects and is delivered, and so is a permission answer after the next reset', async () => {
    const { s } = open();
    expect(await within(s.send('c1', 'one'))).toEqual({ dup: false });
    channels[0]!.gone = true;
    expect(await within(s.send('c2', 'two'))).toEqual({ dup: false });
    expect(attaches).toEqual(['live', 'live']);
    channels[1]!.gone = true;
    await within(s.answer('r1', { allow: true }));
    expect(attaches).toEqual(['live', 'live', 'live']);
    expect(written).toEqual(['A:c1', 'B:c2', 'C:answer:r1']);
  });

  it('F-12 near-miss: a channel still open is reused — two turns, one attach', async () => {
    const { s } = open();
    expect(await within(s.send('n1', 'one'))).toEqual({ dup: false });
    expect(await within(s.send('n2', 'two'))).toEqual({ dup: false });
    expect(attaches).toEqual(['live']);
    expect(written).toEqual(['A:n1', 'A:n2']);
  });

  it('F-42 a write on the old channel that fails AFTER the pump reconnected does not close the new channel: the next turn goes over it, no third attach', async () => {
    const { s } = open();
    expect(await within(s.send('c1', 'one'))).toEqual({ dup: false });
    let release: () => void = () => undefined;
    channels[0]!.hold = new Promise<void>((done) => {
      release = done;
    });
    const answered = s.answer('r1', { allow: true });
    await pause(20);
    channels[0]!.gone = true;
    expect(await within(s.send('c2', 'two'))).toEqual({ dup: false });
    release();
    await expect(within(answered)).rejects.toThrow(/host channel closed/);
    expect(channels[1]!.closes).toBe(0);
    expect(await within(s.send('c3', 'three'))).toEqual({ dup: false });
    expect(attaches).toEqual(['live', 'live']);
    expect(written).toEqual(['A:c1', 'B:c2', 'B:c3']);
  });

  it('F-14 close during a connect that then succeeds: the turn already refused by close never reaches the CLI — nothing written, no send in the input record, the late channel closed', async () => {
    script = ['slow-live'];
    const { s, dir } = open();
    const sent = s.send('c1', 'one');
    await pause(SLOW_MS / 4);
    s.close();
    await expect(within(sent)).rejects.toThrow(/session closed/);
    await pause(SLOW_MS + 100);
    expect(attaches).toEqual(['slow-live']);
    expect(written).toEqual([]);
    expect(readIoRecord(dir).sends).toEqual([]);
    expect(channels[0]!.closes).toBe(1);
  });

  it('F-14 quiesce during a connect that then succeeds: the turn already refused by quiesce never reaches the CLI — nothing written, no send in the input record, the channel closed by quiesce', async () => {
    script = ['slow-live'];
    const { s, dir } = open();
    const sent = s.send('q1', 'one');
    await pause(SLOW_MS / 4);
    const quiesced = s.quiesce();
    await expect(within(sent)).rejects.toThrow(/session stopping/);
    await within(quiesced);
    await pause(50);
    expect(attaches).toEqual(['slow-live']);
    expect(written).toEqual([]);
    expect(readIoRecord(dir).sends).toEqual([]);
    expect(channels[0]!.closes).toBe(1);
  });

  it('F-14 the CLI exits while a permission answer connects: the late channel is not taken — the answer is refused, nothing written, the channel closed', async () => {
    script = ['slow-live'];
    const { s, dir } = open();
    const answered = s.answer('r1', { allow: true });
    await pause(SLOW_MS / 4);
    writeFileSync(sessionFile(dir, 'exit'), JSON.stringify({ code: 0 }));
    await expect(within(answered)).rejects.toThrow(/session ended/);
    expect(attaches).toEqual(['slow-live']);
    expect(written).toEqual([]);
    expect(channels[0]!.closes).toBe(1);
  });
});
