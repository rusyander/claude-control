import { connect, createServer, type Server, type Socket } from 'node:net';
import { afterAll, describe, expect, it } from 'vitest';
import { HostConnection } from './client.ts';
import { decode, encode, lineSplitter, type HostMessage } from './protocol.ts';

/**
 * Срок подтверждения записи (ack) у `HostConnection.send` (остаток D4): ack нет `ackTimeoutMs` —
 * отказ записи, канал закрыт (у хоста, не подтвердившего запись, канал считается сломанным:
 * ждущие на нём получают отказ, повтор идёт новым подключением). Подтверждение в срок снимает
 * таймер: канал живёт дальше, поздний таймер ничего не рвёт. Сокеты настоящие, «хост» — тест.
 */

const servers: Server[] = [];
afterAll(() => {
  for (const server of servers) server.close();
});

async function pair(): Promise<{ core: Socket; host: Socket; inputs: string[] }> {
  const inputs: string[] = [];
  let host: Socket | undefined;
  const server = createServer((s) => {
    host = s;
    s.on('error', () => undefined);
    s.on(
      'data',
      lineSplitter((line) => {
        const message = decode<{ t: string; cmdId?: string }>(line);
        if (message?.t === 'input' && message.cmdId) inputs.push(message.cmdId);
      }),
    );
  });
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', () => done()));
  const { port } = server.address() as { port: number };
  const core = connect(port, '127.0.0.1');
  core.on('error', () => undefined);
  await new Promise<void>((done) => core.once('connect', () => done()));
  for (let i = 0; i < 100 && !host; i += 1) await new Promise((d) => setTimeout(d, 10));
  if (!host) throw new Error('no server side');
  return { core, host, inputs };
}

function wire(core: Socket, ackTimeoutMs: number): HostConnection {
  const connection = new HostConnection(core, { ackTimeoutMs });
  core.on(
    'data',
    lineSplitter((line) => {
      const message = decode<HostMessage>(line);
      if (message) connection.receive(message);
    }),
  );
  return connection;
}

const pause = (ms: number): Promise<void> => new Promise((d) => setTimeout(d, ms));

/**
 * Срок ack случая. Паузы внутри срока (20–30 мс) должны оставлять ему запас на остановку цикла
 * событий под параллельной нагрузкой: при сроке 100 мс таймер ack срабатывал раньше второй отправки
 * или раньше ответа хоста, и случай краснел без дефекта (F-64). Платит срок только пауза «после
 * срока» (`ACK_MS + 100`).
 */
const ACK_MS = 400;

describe('D4 residual: HostConnection.send ack bound', () => {
  it('D4 ack bound: no ack within ackTimeoutMs — the send fails naming the cmdId and the bound, the channel is closed, every other wait on it fails too', async () => {
    const { core, inputs } = await pair();
    const connection = wire(core, ACK_MS);
    const first = connection.send('c1', 'one\n');
    await pause(30);
    const second = connection.send('c2', 'two\n');
    await expect(first).rejects.toThrow(
      new RegExp(`^host ack for c1 timed out after ${ACK_MS} ms$`),
    );
    await expect(second).rejects.toThrow(/^host channel closed$/);
    expect(core.destroyed).toBe(true);
    expect(inputs).toEqual(['c1', 'c2']);
  });

  it('D4 ack bound near-miss: an ack within the bound resolves the send and clears its timer — past the bound the channel is still open and takes the next send', async () => {
    const { core, host } = await pair();
    const connection = wire(core, ACK_MS);
    const sent = connection.send('c3', 'three\n');
    await pause(20);
    host.write(encode({ t: 'ack', cmdId: 'c3', dup: false }));
    expect(await sent).toEqual({ dup: false });
    await pause(ACK_MS + 100);
    expect(core.destroyed).toBe(false);
    const next = connection.send('c4', 'four\n');
    await pause(20);
    host.write(encode({ t: 'ack', cmdId: 'c4', dup: true }));
    expect(await next).toEqual({ dup: true });
    connection.close();
  });

  it('D4 ack bound near-miss: a refusal within the bound settles the send once — the timer does not fire a second outcome or close the channel', async () => {
    const { core, host } = await pair();
    const connection = wire(core, ACK_MS);
    const sent = connection.send('c5', 'five\n');
    await pause(20);
    host.write(encode({ t: 'refused', cmdId: 'c5', reason: 'cli stdin closed' }));
    await expect(sent).rejects.toThrow(/^input c5 refused by host: cli stdin closed$/);
    await pause(ACK_MS + 100);
    expect(core.destroyed).toBe(false);
    connection.close();
  });

  it('F-76 the same cmdId sent again right after its ack timed out (before the close handler ran) is refused as a closed channel, not handed the settled timeout of the first send; nothing written twice', async () => {
    const { core, inputs } = await pair();
    const connection = wire(core, ACK_MS);
    const first = connection.send('c6', 'six\n');
    await expect(first).rejects.toThrow(
      new RegExp(`^host ack for c6 timed out after ${ACK_MS} ms$`),
    );
    const again = connection.send('c6', 'six\n');
    expect(again).not.toBe(first);
    await expect(again).rejects.toThrow(/^host channel closed$/);
    expect(inputs).toEqual(['c6']);
  });
});
