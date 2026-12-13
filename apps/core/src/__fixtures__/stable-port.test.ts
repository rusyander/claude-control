import { createServer, type Server } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ephemeralRange,
  portTaken,
  stablePort,
  stableRange,
  withStablePort,
} from './stable-port.ts';

/**
 * Порт, известный до запуска слушателя: вне эфемерного диапазона машины (ОС его сама не выдаст
 * соседнему воркеру) и с повтором, когда номер всё же занят. Проверки идут по настоящим сокетам.
 */

const held: Server[] = [];
afterEach(async () => {
  await Promise.all(held.splice(0).map((s) => new Promise<void>((done) => s.close(() => done()))));
});

function hold(port: number): Promise<Server> {
  return new Promise((done, fail) => {
    const server = createServer();
    server.once('error', fail);
    server.listen({ host: '127.0.0.1', port, exclusive: true }, () => {
      held.push(server);
      done(server);
    });
  });
}

const portOf = (server: Server): number => (server.address() as { port: number }).port;

describe('stable port fixture', () => {
  it('picks a free port outside the machine ephemeral range, and listen(0) never hands one out there', async () => {
    const ephemeral = ephemeralRange();
    expect(ephemeral.from).toBeGreaterThan(1_023);
    expect(ephemeral.to).toBeGreaterThanOrEqual(ephemeral.from);
    const port = await stablePort();
    expect(port < ephemeral.from || port > ephemeral.to).toBe(true);
    expect(portOf(await hold(port))).toBe(port);
    // Предпосылка на этой машине: порты ОС (listen 0) лежат в прочитанном диапазоне.
    const range = stableRange(ephemeral)!;
    for (let i = 0; i < 20; i += 1) {
      const os = portOf(await hold(0));
      expect(os >= range.from && os <= range.to, `listen(0) gave ${os}`).toBe(false);
    }
  });

  it('places the stable range below the ephemeral one, above it when it starts too low, nowhere when it covers all', () => {
    expect(stableRange({ from: 49_152, to: 65_535 })).toEqual({ from: 20_000, to: 49_151 });
    expect(stableRange({ from: 32_768, to: 60_999 })).toEqual({ from: 20_000, to: 32_767 });
    expect(stableRange({ from: 1_025, to: 60_000 })).toEqual({ from: 60_001, to: 65_535 });
    expect(stableRange({ from: 1_025, to: 65_535 })).toBeUndefined();
  });

  it('retries on a taken port with a new one and hands back what start returned', async () => {
    const seen: number[] = [];
    const result = await withStablePort(async (port) => {
      seen.push(port);
      if (seen.length === 1) {
        await hold(port);
        await hold(port); // настоящий EADDRINUSE от listen
      }
      return `on ${port}`;
    });
    expect(seen).toHaveLength(2);
    expect(seen[1]).not.toBe(seen[0]);
    expect(result).toBe(`on ${seen[1]}`);
  });

  it('a portTaken signal retries too; any other error goes up at once; attempts are bounded', async () => {
    let calls = 0;
    await expect(
      withStablePort(async () => {
        calls += 1;
        throw new Error('not a port problem');
      }),
    ).rejects.toThrow('not a port problem');
    expect(calls).toBe(1);

    calls = 0;
    await expect(
      withStablePort(async (port) => {
        calls += 1;
        throw portTaken(port, 'gateway waiting');
      }, 3),
    ).rejects.toThrow(/taken on every one of 3 attempts: port \d+ taken: gateway waiting/);
    expect(calls).toBe(3);
  });
});
