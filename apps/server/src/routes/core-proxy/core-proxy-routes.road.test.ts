import { createServer, type Server } from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { processStartOf } from '../../lib/listen-identity/listen-identity.ts';
import { createCoreProxyRoutes } from './core-proxy-routes.ts';

/**
 * P-1: удалённая дорога была «человеком». Прокладка пересылала pid того, кто держит конец
 * соединения; за прокси удалённого доступа это `tailscaled.exe` — не из сессии, и ядро звало его
 * `clear`. Теперь, когда пир прокладки — прокси удалённого доступа (по имени образа), прокладка
 * шлёт отметку дороги `x-agentdeck-peer-road: remote` и НЕ шлёт pid. Здесь — настоящая прокладка,
 * настоящий сокет, «таблица TCP» и «имя образа» подставлены (внешняя граница ОС), «ядро» — заглушка,
 * записывающая заголовки.
 */

const TOKEN = 'core-token-for-the-road-test';
const ROAD = 'x-agentdeck-peer-road';
const PID = 'x-agentdeck-peer-pid';

let home = '';
let stub: Server | undefined;
let stubPort = 0;
let panel: FastifyInstance | undefined;
let panelUrl = '';
let panelPort = 0;
/** Чей это конец соединения по «таблице TCP» и как зовут образ процесса. */
let peerPid: number | undefined = 4242;
let imageOf: (pid: number) => Promise<string | null | undefined> = async () => 'node.exe';
const seen: { path?: string; road?: string; pid?: string }[] = [];

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), 'cc-core-road-'));
  writeFileSync(join(home, 'token'), TOKEN);
  stub = createServer((req, res) => {
    const row: (typeof seen)[number] = { path: req.url };
    const road = req.headers[ROAD];
    if (typeof road === 'string') row.road = road;
    const pid = req.headers[PID];
    if (typeof pid === 'string') row.pid = pid;
    seen.push(row);
    req.resume();
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      res.end('{"ok":true}');
    });
  });
  await new Promise<void>((done) => stub!.listen(0, '127.0.0.1', done));
  stubPort = (stub.address() as AddressInfo).port;
  const start = await processStartOf(process.pid);
  if (!start) throw new Error('own process start is unreadable on this OS');
  writeFileSync(
    join(home, 'procs.json'),
    JSON.stringify({
      v: 1,
      cores: [
        {
          build: 'test',
          pid: process.pid,
          pidStart: start,
          bootId: 'boot',
          port: stubPort,
          url: `http://127.0.0.1:${stubPort}`,
          startedAt: Date.now(),
          home,
          portDecision: { rejected: [] },
        },
      ],
      servers: [],
    }),
  );
  panel = Fastify({ logger: false });
  createCoreProxyRoutes({
    home: () => home,
    readTcp: async (wanted) =>
      peerPid === undefined
        ? undefined
        : [...wanted].map((localPort) => ({ localPort, remotePort: panelPort, pid: peerPid })),
    processName: (pid: number) => imageOf(pid),
  } as Parameters<typeof createCoreProxyRoutes>[0])(panel);
  await panel.listen({ host: '127.0.0.1', port: 0 });
  panelPort = (panel.server.address() as AddressInfo).port;
  panelUrl = `http://127.0.0.1:${panelPort}`;
}, 30_000);

afterAll(async () => {
  await panel?.close();
  await new Promise((done) => (stub ? stub.close(done) : done(undefined)));
  rmSync(home, { recursive: true, force: true });
});

beforeEach(() => {
  seen.length = 0;
  peerPid = 4242;
  imageOf = async () => 'node.exe';
});

const post = (headers: Record<string, string> = {}) =>
  fetch(`${panelUrl}/api/core/commands`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ cmdId: 'c' }),
  });

describe('core proxy marks the remote road (P-1)', () => {
  it('the peer is an image named tailscaled.exe: the road mark goes out and the pid does not', async () => {
    imageOf = async (pid) => (pid === 4242 ? 'tailscaled.exe' : 'node.exe');
    expect((await post()).status).toBe(200);
    expect(seen).toEqual([{ path: '/v1/commands', road: 'remote' }]);
  });

  it.each(['tailscaled', 'Tailscaled.EXE', 'tailscale-ipn.exe'])(
    'the proxy image %s is the remote road',
    async (name) => {
      imageOf = async () => name;
      await post();
      expect(seen).toEqual([{ path: '/v1/commands', road: 'remote' }]);
    },
  );

  it('an ordinary local peer: the pid goes out, no road mark', async () => {
    expect((await post()).status).toBe(200);
    expect(seen).toEqual([{ path: '/v1/commands', pid: '4242' }]);
  });

  it('the image name cannot be read: pid 0 (the core then accepts only a device signature), no pid of a stranger', async () => {
    imageOf = async () => undefined;
    await post();
    expect(seen).toEqual([{ path: '/v1/commands', pid: '0' }]);
  });

  it('the peer process is already gone: pid 0, not a guess', async () => {
    imageOf = async () => null;
    await post();
    expect(seen).toEqual([{ path: '/v1/commands', pid: '0' }]);
  });

  it('the table does not name the peer: pid 0 and no image lookup', async () => {
    peerPid = undefined;
    let looked = 0;
    imageOf = async () => {
      looked += 1;
      return 'tailscaled.exe';
    };
    await post();
    expect(seen).toEqual([{ path: '/v1/commands', pid: '0' }]);
    expect(looked).toBe(0);
  });

  it('client-sent peer headers never reach the core, on a local peer and on the remote road', async () => {
    await post({ [PID]: '1', [ROAD]: 'remote' });
    imageOf = async () => 'tailscaled.exe';
    await post({ [PID]: '1', [ROAD]: 'local' });
    expect(seen).toEqual([
      { path: '/v1/commands', pid: '4242' },
      { path: '/v1/commands', road: 'remote' },
    ]);
  });

  it('a GET carries neither the road mark nor the pid', async () => {
    imageOf = async () => 'tailscaled.exe';
    await fetch(`${panelUrl}/api/core/nonce?page=p`, { headers: { [PID]: '1', [ROAD]: 'remote' } });
    expect(seen).toEqual([{ path: '/v1/nonce?page=p' }]);
  });
});
