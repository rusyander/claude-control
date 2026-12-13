import { createServer, type Server, type ServerResponse } from 'node:http';
import { afterAll, describe, expect, it } from 'vitest';
import type { RouteLease, RouteRecorder } from '@agentdeck/contracts/core/routes';
import { createRouterClient } from './client.ts';
import type { OwnContext } from './route/context.ts';
import { createOwnEndpoint } from './route/reads.ts';

/**
 * Имя на проводе у адреса `local:own` (`RouteEndpoint.model`) и его запасной путь: список
 * маршрутизатора спрашивается только у живого сервера; ошибка, нечитаемый ответ, ответ без
 * `data[]` или молчание дольше короткого срока — адрес выдаётся всё равно, без `model` (сеанс
 * идёт с именем запроса, как до правки). Маршрутизатор — настоящий HTTP на 127.0.0.1, клиент
 * маршрутизатора настоящий; подменены только живость по личности и держатель аренды.
 */

type Mode = 'list' | 'list-exact' | 'http-500' | 'hang' | 'not-json' | 'no-data';

const servers: Server[] = [];
const hung: ServerResponse[] = [];
afterAll(async () => {
  for (const res of hung) res.destroy();
  await Promise.all(servers.map((s) => new Promise((done) => s.close(done))));
});

async function router(mode: Mode): Promise<{ origin: string; modelsHits: () => number }> {
  let hits = 0;
  const server = createServer((req, res) => {
    if (req.url === '/health') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"status":"ok"}');
      return;
    }
    if (req.url !== '/models') {
      res.writeHead(404);
      res.end();
      return;
    }
    hits += 1;
    if (mode === 'hang') {
      hung.push(res);
      return;
    }
    if (mode === 'http-500') {
      res.writeHead(500);
      res.end('boom');
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    if (mode === 'not-json') res.end('<html>not json</html>');
    else if (mode === 'no-data') res.end('{"object":"list"}');
    else {
      const id = mode === 'list-exact' ? 'tiny-model:27b' : 'tiny-model:27B';
      res.end(JSON.stringify({ data: [{ id, status: { value: 'loaded' } }] }));
    }
  });
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const { port } = server.address() as { port: number };
  return { origin: `http://127.0.0.1:${port}`, modelsHits: () => hits };
}

const silent: RouteRecorder = {
  decision: () => undefined,
  created: () => undefined,
  verified: () => undefined,
  leak: () => undefined,
};

const lease: RouteLease = {
  leaseId: 'lease-1',
  routeId: 'local:own',
  model: 'tiny-model:27b',
  resources: [],
};

function endpointOver(
  origin: string,
  extra: { wireName?: boolean; wireNameTimeoutMs?: number } = { wireNameTimeoutMs: 300 },
) {
  const ctx = {
    options: { workRoot: 'unused', ...extra },
    id: 'local:own',
    held: new Map([
      [
        lease.leaseId,
        {
          lease,
          router: {
            origin,
            port: Number(new URL(origin).port),
            identity: { pid: process.pid, start: 'test' },
            marker: 'm',
            client: createRouterClient(origin),
          },
          dialect: 'anthropic-messages',
        },
      ],
    ]),
    liveness: async () => ({ live: 'alive' }),
  } as unknown as OwnContext;
  return createOwnEndpoint(ctx);
}

describe('local:own endpoint: the router id on the wire and its fallback', () => {
  it('the router lists a case variant: the endpoint carries it as model', async () => {
    const r = await router('list');
    const got = await endpointOver(r.origin)(lease, silent);
    expect(got).toEqual({
      baseUrl: r.origin,
      dialect: 'anthropic-messages',
      keyRef: null,
      model: 'tiny-model:27B',
    });
  });

  it('the router lists the asked name itself: no model field (build 11193 sees no change)', async () => {
    const r = await router('list-exact');
    const got = await endpointOver(r.origin)(lease, silent);
    expect(got).toEqual({ baseUrl: r.origin, dialect: 'anthropic-messages', keyRef: null });
  });

  it.each(['http-500', 'not-json', 'no-data'] as const)(
    '/models answers %s: the endpoint is still given, without model (asked name)',
    async (mode) => {
      const r = await router(mode);
      const got = await endpointOver(r.origin)(lease, silent);
      expect(got).toEqual({ baseUrl: r.origin, dialect: 'anthropic-messages', keyRef: null });
      expect(r.modelsHits()).toBe(1);
    },
  );

  it('/models hangs: the short timeout gives the endpoint without model, never the 10 s client timeout', async () => {
    const r = await router('hang');
    const began = Date.now();
    const got = await endpointOver(r.origin)(lease, silent);
    const took = Date.now() - began;
    expect(got).toEqual({ baseUrl: r.origin, dialect: 'anthropic-messages', keyRef: null });
    expect(r.modelsHits()).toBe(1);
    expect(took).toBeGreaterThanOrEqual(250);
    expect(took).toBeLessThan(2_000);
  });

  it('no timeout option: the default 3 s cap applies, not the 10 s client timeout', async () => {
    const r = await router('hang');
    const began = Date.now();
    const got = await endpointOver(r.origin, {})(lease, silent);
    const took = Date.now() - began;
    expect(got).toEqual({ baseUrl: r.origin, dialect: 'anthropic-messages', keyRef: null });
    expect(took).toBeGreaterThanOrEqual(2_500);
    expect(took).toBeLessThan(5_000);
  }, 15_000);

  it('wireName false (the panel hold): the list is never asked, a hanging /models costs nothing', async () => {
    const r = await router('hang');
    const began = Date.now();
    const got = await endpointOver(r.origin, { wireName: false })(lease, silent);
    expect(Date.now() - began).toBeLessThan(250);
    expect(got).toEqual({ baseUrl: r.origin, dialect: 'anthropic-messages', keyRef: null });
    expect(r.modelsHits()).toBe(0);
  });
});
