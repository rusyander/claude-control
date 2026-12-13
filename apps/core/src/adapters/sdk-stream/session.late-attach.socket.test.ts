import { randomUUID } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { channelPath, removeChannel } from '../../platform/control-channel.ts';
import { waitFor } from '../../platform/__fixtures__/harness.ts';
import type { LivenessProbe } from '../../platform/process-identity.ts';
import {
  decode,
  encode,
  lineSplitter,
  sessionFile,
  type ClientMessage,
  type HostRecord,
} from '../../session-host/protocol.ts';
import type { SdkRule } from './normalise.ts';
import { SdkSession } from './session.ts';

/**
 * Опоздавшее подключение к хосту на НАСТОЯЩИХ каналах (F-14 r3): настоящие `attachSession`, `open`,
 * `HostConnection` и насос `SdkSession`, хост — поддельный сервер на том же канале и протоколе (клиент
 * один, как в `host.ts`). Подменена только проверка живости pid хоста — граница с таблицей процессов
 * ОС. Приветствие опоздавшего канала читается раньше его закрытия с той стороны, поэтому по
 * опоздавшему каналу насос не может узнать, кого хост держит, — решает состояние своего канала.
 */

vi.mock('../../platform/process-identity.ts', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../platform/process-identity.ts')>();
  const alive: LivenessProbe = {
    isAlive: async () => 'alive',
    identityOf: async () => ({ unknown: 'unused' }),
    snapshot: async () => ({ unknown: 'unused' }),
  };
  return { ...real, createLivenessProbe: () => alive };
});

interface Conn {
  n: number;
  socket: Socket;
  byHost: boolean;
}

interface FakeHost {
  log: string[];
  inputs: string[];
  closedByClient: number[];
  /** Как `host.ts`: прежний клиент сбрасывается, новому — приветствие. */
  accept(conn: Conn): void;
  /** Хост принял канал раньше повтора и сбросил его ради повтора; приветствие клиент читает только теперь. */
  welcomeAndDrop(conn: Conn): void;
}

const servers: Server[] = [];
const channels: string[] = [];
const sessions: SdkSession[] = [];
afterEach(() => {
  for (const s of sessions.splice(0)) s.close();
  for (const server of servers.splice(0)) server.close();
  for (const channel of channels.splice(0)) removeChannel(channel);
});

async function fakeHost(channel: string, onHello: (conn: Conn, host: FakeHost) => void) {
  let client: Conn | undefined;
  let count = 0;
  const welcome = (conn: Conn): void => {
    conn.socket.write(
      encode({ t: 'welcome', host: { pid: 1, start: 'h' }, child: null, exited: null }),
    );
  };
  const drop = (conn: Conn): void => {
    conn.byHost = true;
    host.log.push(`close#${conn.n}`);
    conn.socket.destroy();
  };
  const host: FakeHost = {
    log: [],
    inputs: [],
    closedByClient: [],
    accept(conn) {
      if (client && client !== conn && !client.byHost) drop(client);
      client = conn;
      welcome(conn);
    },
    welcomeAndDrop(conn) {
      welcome(conn);
      drop(conn);
    },
  };
  const server = createServer((socket) => {
    count += 1;
    const conn: Conn = { n: count, socket, byHost: false };
    let hello = false;
    socket.on('error', () => undefined);
    socket.on('close', () => {
      if (!conn.byHost) host.closedByClient.push(conn.n);
      if (client === conn) client = undefined;
    });
    socket.on(
      'data',
      lineSplitter((line) => {
        const message = decode<ClientMessage>(line);
        if (!message) return;
        if (!hello) {
          hello = true;
          host.log.push(`hello#${conn.n}`);
          onHello(conn, host);
          return;
        }
        if (message.t === 'input' && client === conn) {
          host.inputs.push(`${message.cmdId}@#${conn.n}`);
          socket.write(encode({ t: 'ack', cmdId: message.cmdId, dup: false }));
        }
      }),
    );
  });
  servers.push(server);
  removeChannel(channel);
  channels.push(channel);
  await new Promise<void>((done) => server.listen(channel, () => done()));
  return host;
}

const ECHO: SdkRule = {
  echo: true,
  mapPermission: (raw) => ({ action: 'exec', target: raw.tool, tool: raw.tool, display: raw.tool }),
};

function session(channel: string): SdkSession {
  const dir = mkdtempSync(join(tmpdir(), 'sdk-late-attach-'));
  writeFileSync(sessionFile(dir, 'stdout'), '');
  writeFileSync(sessionFile(dir, 'token'), 't'.repeat(48));
  const record: HostRecord = {
    v: 1,
    host: { pid: 1, start: 'h' },
    child: null,
    channel,
    startedAt: 0,
  };
  writeFileSync(sessionFile(dir, 'host'), JSON.stringify(record));
  const s = new SdkSession(dir, ECHO, {
    pollMs: 10,
    sendConnect: { tries: 3, gapMs: 20, timeoutMs: CONNECT_MS },
  });
  sessions.push(s);
  return s;
}

/**
 * Тайм-аут подключения. Приветствие опоздавшего канала тест держит сам, поэтому длина тайм-аута
 * стоит только ожидания первого подключения, а приветствие повтора по настоящему каналу должно в
 * него уложиться и под нагрузкой процессора (50 мс не хватало, и появлялось лишнее подключение).
 */
const CONNECT_MS = 2_000;
const SEND_MS = 15_000;
const pause = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));
const within = <T>(p: Promise<T>, ms = SEND_MS): Promise<T | 'stuck'> =>
  Promise.race([p, pause(ms).then(() => 'stuck' as const)]);
/** Первое подключение: хост молчит на его приветствие, пока тест не решит, что с ним делать. */
async function lateHost(channel: string): Promise<{ host: FakeHost; first: () => Conn }> {
  const late: Conn[] = [];
  const host = await fakeHost(channel, (conn, h) => {
    if (conn.n === 1) late.push(conn);
    else h.accept(conn);
  });
  const first = (): Conn => {
    const conn = late[0];
    if (!conn) throw new Error('the first attach never said hello');
    return conn;
  };
  return { host, first };
}

describe('sdk-stream pump — a late host attach over real channels', () => {
  it('F-44 the host had accepted the late hello before the retry and dropped it for the retry; its welcome is read only after the retry is in use — the pump keeps the live retry channel: two attaches, the second send over it, nothing closed by the client', async () => {
    const channel = channelPath(`late-a-${randomUUID().slice(0, 8)}`);
    const { host, first } = await lateHost(channel);
    const s = session(channel);
    expect(await within(s.send('b1', 'one\n'))).toEqual({ dup: false });
    // Повтор уже в работе — только теперь клиент читает приветствие опоздавшего канала.
    host.welcomeAndDrop(first());
    await pause(200);
    expect(await within(s.send('b2', 'two\n'))).toEqual({ dup: false });
    expect(host.inputs).toEqual(['b1@#2', 'b2@#2']);
    expect(host.log.filter((line) => line.startsWith('hello'))).toEqual(['hello#1', 'hello#2']);
    expect(host.closedByClient).toEqual([]);
  }, 40_000);

  it('F-04 the host accepts the late hello after the retry and drops the retry channel (one client): the next send reconnects and is delivered', async () => {
    const channel = channelPath(`late-b-${randomUUID().slice(0, 8)}`);
    const { host, first } = await lateHost(channel);
    const s = session(channel);
    expect(await within(s.send('b1', 'one\n'))).toEqual({ dup: false });
    // Повтор уже в работе — хост только теперь принимает опоздавшего и сбрасывает повтор.
    host.accept(first());
    await waitFor(
      () => (host.closedByClient.includes(1) ? true : undefined),
      SEND_MS,
      'the pump closes the late channel',
    );
    expect(await within(s.send('b2', 'two\n'))).toEqual({ dup: false });
    expect(host.inputs).toEqual(['b1@#2', 'b2@#3']);
    expect(host.log.filter((line) => line.startsWith('hello'))).toEqual([
      'hello#1',
      'hello#2',
      'hello#3',
    ]);
    // Опоздавший канал насос закрыл сам: он ему не нужен.
    expect(host.closedByClient).toEqual([1]);
  }, 40_000);
});
