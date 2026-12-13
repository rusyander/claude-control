import { randomUUID } from 'node:crypto';
import { createServer, type Server, type Socket } from 'node:net';
import type { RouteRecorder, RouteResource } from '@agentdeck/contracts/core/routes';
import { startStubModel, type StubModel } from '@agentdeck/stub-model';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { createLivenessProbe, type ProcessIdentity } from '../../../platform/process-identity.ts';
import { STUB_IDENTITY_PATH } from '../stub-config.ts';
import { createStubRoute, parseStubServerRef } from '../stub.ts';
import { stillOurs } from './still-ours.ts';

/**
 * Проба «наш сервер-заглушка отпустил порт» на настоящем маршруте: живой наш сервер — красный по
 * владельцу и по модели; порт, который после закрытия занял чужой (другая заглушка с другим
 * владельцем, молчащий TCP), — не наш; свободный — не наш.
 */

const seen: ProcessIdentity[] = [];
const strangers: (StubModel | Server)[] = [];
const accepted: Socket[] = [];

afterEach(async () => {
  for (const socket of accepted.splice(0)) socket.destroy();
  for (const one of strangers.splice(0))
    await ('baseUrl' in one ? one.close() : new Promise<void>((done) => one.close(() => done())));
});

afterAll(async () => {
  const probe = createLivenessProbe();
  for (const identity of seen)
    if ((await probe.isAlive(identity, { fresh: true })) === 'alive') process.kill(identity.pid);
});

function recorder(): { record: RouteRecorder; resources: RouteResource[] } {
  const resources: RouteResource[] = [];
  return {
    resources,
    record: {
      decision: () => undefined,
      created: (r) => void resources.push(r),
      verified: () => undefined,
      leak: () => undefined,
    },
  };
}

/** Чужой HTTP-сервер-заглушка на порту: отвечает на путь личности, но другим владельцем. */
async function strangerStub(port: number): Promise<void> {
  strangers.push(
    await startStubModel({
      port,
      script: ['stranger'],
      route: ({ path }) =>
        path === STUB_IDENTITY_PATH ? { body: { owner: 'someone-else', pid: 1 } } : undefined,
    }),
  );
}

/** Чужой TCP-слушатель, который принимает и молчит; порт — от ОС. */
async function silentListener(): Promise<number> {
  // Принятые сокеты — под рукой: закрытие сервера ждёт их, а держатель молчит.
  const server = createServer((socket) => void accepted.push(socket));
  await new Promise<void>((done) => server.listen({ host: '127.0.0.1', port: 0 }, () => done()));
  strangers.push(server);
  return (server.address() as { port: number }).port;
}

describe('stub fixture: is the port still held by OUR stub server', () => {
  it('our live server is recognised by owner and by its own model; after release a stranger on the port is not ours', async () => {
    const model = `probe-${randomUUID()}`;
    const route = createStubRoute({
      name: 'still-ours',
      script: ['x'],
      models: ['stub-model', model],
    });
    const r = recorder();
    const lease = await route.acquire({ taskId: 't', model: 'stub-model' }, r.record);
    const resource = r.resources[0]!;
    const parsed = parseStubServerRef(resource.ref);
    if ('unreadable' in parsed) throw new Error(parsed.unreadable);
    seen.push(parsed.identity);
    const port = parsed.port;

    expect(await stillOurs(port, { owner: resource.rid })).toMatch(
      new RegExp(
        `^port ${port} still held by our stub server: .*owner ${resource.rid}, pid ${parsed.identity.pid}$`,
      ),
    );
    expect(await stillOurs(port, { model })).toBe(
      `port ${port} still held by our stub server: /v1/models lists ${model}`,
    );
    // Живой, но чужой для этой пробы: другой владелец, другая модель.
    expect(await stillOurs(port, { owner: 'not-this-rid' })).toBeUndefined();
    expect(await stillOurs(port, { model: 'not-this-model' })).toBeUndefined();

    await route.release(lease, recorder().record);
    expect(await stillOurs(port, { owner: resource.rid })).toBeUndefined();
    // Гонка, ради которой проба: порт отпущен и тут же занят соседом.
    // Сосед успел раньше нашего чужака (EADDRINUSE) — порт и так у чужого, проба та же.
    await strangerStub(port).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'EADDRINUSE') throw error;
    });
    expect(await stillOurs(port, { owner: resource.rid })).toBeUndefined();
    expect(await stillOurs(port, { model })).toBeUndefined();
  }, 60_000);

  it('a silent stranger holding the port is not ours', async () => {
    const port = await silentListener();
    expect(await stillOurs(port, { owner: 'any' })).toBeUndefined();
  }, 30_000);
});
