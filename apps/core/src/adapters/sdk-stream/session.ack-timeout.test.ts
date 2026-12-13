import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import type { AdapterEvent } from '../adapter.types.ts';
import { launchSession } from '../../session-host/launch.ts';
import type { Identity } from '../../session-host/protocol.ts';
import { stopTree } from '../../platform/tree-stop.ts';
import type { SdkRule } from './normalise.ts';
import { appendIoRecord } from './io-record.ts';
import { SdkSession } from './session.ts';

/**
 * Остаток D4: хост принял канал, а подтверждения записи (ack) нет. Хост подтверждает ввод только
 * после записи, которую ОС приняла (F-22); CLI, который stdin не читает, с вводом больше буфера
 * канала держит запись — и ack — вечно. Раньше отправка ждала его без срока: шаг висел. Теперь
 * срок тот же, что у подключения: вышел — неудача записи (канал закрыт, повтор решает насос).
 *
 * Настоящие: хост сессии, его канал и запись в stdin, `attachSession`, `HostConnection`, насос.
 * Подставной только CLI — `node`, который stdin не читает (граница: чужой процесс).
 */

const ECHO: SdkRule = {
  echo: true,
  mapPermission: (raw) => ({ action: 'exec', target: raw.tool, tool: raw.tool, display: raw.tool }),
};

/** Больше буфера канала stdin на любой ОС (64 КБ): запись не кончится, пока CLI не читает. */
const BIG = `${'x'.repeat(2 * 1024 * 1024)}\n`;
const ACK_MS = 500;

const root = mkdtempSync(join(tmpdir(), 'sdk-ack-timeout-'));
const trees: Identity[] = [];
const opened: SdkSession[] = [];
afterEach(() => {
  for (const s of opened.splice(0)) s.close();
});
afterAll(async () => {
  await Promise.all(trees.map((id) => stopTree(id, { graceMs: 500 })));
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}, 60_000);

/** Настоящий хост с CLI, который не читает stdin. */
async function deafSession(name: string): Promise<string> {
  const dir = mkdtempSync(join(root, `${name}-`));
  const launched = await launchSession({
    dir,
    sessionId: `${name}-${Date.now()}`,
    command: process.execPath,
    args: ['-e', 'setInterval(() => {}, 1000)'],
    cwd: dir,
    env: Object.fromEntries(
      Object.entries(process.env).filter((e): e is [string, string] => e[1] !== undefined),
    ),
  });
  if (!launched.ok) throw new Error(launched.reason);
  trees.push(launched.child, launched.host);
  return dir;
}

function pump(dir: string, tries: number, resend?: string): SdkSession {
  if (resend)
    appendIoRecord(dir, { t: 'send', cmdId: resend, uuid: randomUUID(), at: 0, data: BIG });
  const s = new SdkSession(dir, ECHO, {
    pollMs: 20,
    // Подключение к только что поднятому хосту на Windows — до секунды (проба жизни): его срок
    // широкий, узкий — только у ack.
    sendConnect: { tries, gapMs: 20, timeoutMs: 10_000, ackTimeoutMs: ACK_MS },
    ...(resend ? { resume: true } : {}),
  });
  opened.push(s);
  return s;
}

function eventsOf(s: SdkSession): AdapterEvent[] {
  const got: AdapterEvent[] = [];
  void (async () => {
    for await (const event of s.events()) got.push(event);
  })();
  return got;
}

const within = <T>(p: Promise<T>, ms: number): Promise<T | 'stuck'> =>
  Promise.race([p, new Promise<'stuck'>((done) => setTimeout(() => done('stuck'), ms))]);

/**
 * CLI, который начинает читать stdin, только когда появится файл `go` рядом с сеансом, и пишет в
 * `go.n`, сколько байт прочёл (граница: чужой процесс).
 */
async function slowReaderSession(name: string): Promise<{ dir: string; go: string }> {
  const dir = mkdtempSync(join(root, `${name}-`));
  const go = join(dir, 'go');
  const reader = `
    const fs = require('fs'); const go = process.argv[1]; let n = 0;
    const t = setInterval(() => {
      if (!fs.existsSync(go)) return;
      clearInterval(t);
      process.stdin.on('data', (d) => { n += d.length; fs.writeFileSync(go + '.n', String(n)); });
      process.stdin.resume();
    }, 20);`;
  const launched = await launchSession({
    dir,
    sessionId: `${name}-${Date.now()}`,
    command: process.execPath,
    args: ['-e', reader, go],
    cwd: dir,
    env: Object.fromEntries(
      Object.entries(process.env).filter((e): e is [string, string] => e[1] !== undefined),
    ),
  });
  if (!launched.ok) throw new Error(launched.reason);
  trees.push(launched.child, launched.host);
  return { dir, go };
}

describe('D4 residual: a host that accepted the channel never acks the write', () => {
  it('D4 ack timeout: a fresh send whose write the host never acks (the CLI does not read stdin, the input outgrows the pipe) fails after `tries` ack bounds as a write failure naming the attempts — not a hang', async () => {
    const dir = await deafSession('fresh');
    const s = pump(dir, 3);
    const started = Date.now();
    await expect(within(s.send('brief-deaf', BIG), 30_000)).rejects.toThrow(
      /^host ack for brief-deaf timed out after 500 ms; write attempt 3\/3$/,
    );
    expect(Date.now() - started).toBeGreaterThanOrEqual(3 * ACK_MS - 100);
  }, 60_000);

  it('F-12 ack timeout, slow reader: the ack bound passes while the host keeps the write in flight, then the CLI starts reading — the fresh send is retried under the same cmdId on a new channel and resolves as delivered (dup), the CLI got the whole input once, a second send after it goes out', async () => {
    const { dir, go } = await slowReaderSession('slow');
    const s = pump(dir, 5);
    // Канал открыт малой отправкой (она влезает в буфер): подключение к свежему хосту на Windows
    // длится сотни миллисекунд, и срок ack большой отправки идёт уже с её записи.
    expect(await within(s.send('warm', 'hi\n'), 30_000)).toEqual({ dup: false });
    const sent = s.send('brief-slow', BIG);
    // Срок ack первой попытки (500 мс) вышел, CLI начинает читать до исчерпания попыток.
    setTimeout(() => writeFileSync(go, ''), ACK_MS + 200);
    expect(await within(sent, 30_000)).toEqual({ dup: true });
    const read = async (): Promise<number> => {
      for (let i = 0; i < 100; i += 1) {
        const n = existsSync(`${go}.n`) ? Number(readFileSync(`${go}.n`, 'utf8')) : 0;
        if (n >= BIG.length) return n;
        await new Promise((done) => setTimeout(done, 50));
      }
      return -1;
    };
    // Вводная дошла целиком и один раз (конверт сообщения — сотни байт сверх текста): вторая запись
    // дала бы вдвое больше.
    const got = await read();
    expect(got).toBeGreaterThanOrEqual(BIG.length);
    expect(got).toBeLessThan(BIG.length + 2_000);
    expect(await within(s.send('after-slow', 'next\n'), 30_000)).toEqual({ dup: false });
  }, 60_000);

  it('D4 ack timeout, resend: a send of the previous core the host never acks is retried on a new connection (the host answers a repeat of the cmdId as one write in flight) and fails after `tries` writes; the stream names it', async () => {
    const dir = await deafSession('resend');
    const s = pump(dir, 2, 'old-deaf');
    const events = eventsOf(s);
    await expect(within(s.send('old-deaf', 'ignored'), 30_000)).rejects.toThrow(
      /^host ack for old-deaf timed out after 500 ms; write attempt 2\/2$/,
    );
    expect(events.filter((e) => e.type === 'error')).toEqual([
      {
        type: 'error',
        code: 'protocol',
        detail:
          'resend old-deaf of the previous core not delivered: host ack for old-deaf timed out after 500 ms',
      },
    ]);
  }, 60_000);

  it('D4 ack timeout near-miss: the same deaf CLI with an input that fits the pipe buffer — the host writes and acks at once, the send is delivered', async () => {
    const dir = await deafSession('small');
    const s = pump(dir, 3);
    expect(await within(s.send('small-1', 'hello\n'), 30_000)).toEqual({ dup: false });
  }, 60_000);
});
