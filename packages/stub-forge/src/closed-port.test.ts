import { createServer as createHttpServer, type Server } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { assertRefused, CLOSED_PORT, closedPortUrl } from './closed-port.mjs';

/**
 * Адрес пробы `refused`: фиксированный порт 2, а не освобождённый эфемерный (тот ОС отдаёт
 * серверу соседнего файла); самопроверка краснеет, когда на порту кто-то слушает.
 */

let server: Server | undefined;
afterEach(async () => {
  server?.closeAllConnections();
  await new Promise<void>((done) => (server ? server.close(() => done()) : done()));
  server = undefined;
});

describe('closedPortUrl', () => {
  it('is port 2 on loopback, refused by fetch as a connection refusal, not a bad port', async () => {
    expect(CLOSED_PORT).toBe(2);
    const url = await closedPortUrl();
    expect(url).toBe('http://127.0.0.1:2');
    const failure = await fetch(`${url}/api/v4/user`).then(
      () => undefined,
      (error: unknown) => error as { cause?: { code?: string } },
    );
    expect(failure?.cause?.code).toBe('ECONNREFUSED');
  });

  it('self-check goes red on a listening port, naming the port and what answered', async () => {
    server = createHttpServer((_req, res) => {
      res.statusCode = 404;
      res.end('nope');
    });
    await new Promise<void>((done) => server?.listen(0, '127.0.0.1', done));
    const { port } = server.address() as { port: number };
    await expect(assertRefused(port)).rejects.toThrow(
      new RegExp(`dead port ${port}: .*accepted.*HTTP/1\\.1 404 Not Found`),
    );
  });
});
