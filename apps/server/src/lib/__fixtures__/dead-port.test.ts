import { createServer as createHttpServer } from 'node:http';
import { createServer, type Server, type Socket } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { assertRefused, DEAD_PORT, deadPort, deadPortUrl } from './dead-port.ts';

/**
 * Мёртвый адрес для тестов «никто не отвечает»: фиксированный порт вне эфемерного диапазона и вне
 * «плохих портов» fetch; самопроверка краснеет, когда на порту кто-то слушает, — иначе тест на
 * отказ соединения молча говорил бы с чужим сервером.
 */

let server: Server | undefined;
const sockets = new Set<Socket>();
afterEach(async () => {
  for (const socket of sockets) socket.destroy();
  sockets.clear();
  await new Promise<void>((done) => (server ? server.close(() => done()) : done()));
  server = undefined;
});

async function listening(make: () => Server): Promise<number> {
  server = make();
  server.on('connection', (socket: Socket) => sockets.add(socket));
  await new Promise<void>((done) => server?.listen(0, '127.0.0.1', done));
  return (server.address() as { port: number }).port;
}

describe('dead port fixture', () => {
  it('yields port 2, refused by a real TCP connect and by fetch as a connection refusal, not a bad port', async () => {
    expect(await deadPort()).toBe(DEAD_PORT);
    expect(DEAD_PORT).toBe(2);
    expect(await deadPortUrl('/health')).toBe('http://127.0.0.1:2/health');
    const failure = await fetch(await deadPortUrl()).then(
      () => undefined,
      (error: unknown) => error as { cause?: { code?: string } },
    );
    expect(failure?.cause?.code).toBe('ECONNREFUSED');
  });

  it('self-check goes red on a listening HTTP port, naming the port and what answered', async () => {
    const port = await listening(() =>
      createHttpServer((_req, res) => {
        res.statusCode = 404;
        res.end('nope');
      }),
    );
    await expect(assertRefused(port)).rejects.toThrow(
      new RegExp(`dead port ${port}: .*accepted.*HTTP/1\\.1 404 Not Found`),
    );
  });

  it('self-check goes red on a silent listener that only accepts', async () => {
    const port = await listening(() => createServer((socket) => socket.end()));
    await expect(assertRefused(port)).rejects.toThrow(
      new RegExp(`dead port ${port}: .*accepted.*answered: nothing`),
    );
  });
});
