import Fastify from 'fastify';
import type { CoreWorkVolumeReply } from '@agentdeck/contracts/work-volume';
import { describe, expect, it } from 'vitest';
import { registerWorkVolumeRoutes } from './work-volume-routes.ts';

/** Маршрут сводки рабочего тома: читатель ядра подменён, ответ — сводка карточки. */
describe('GET /api/work-volume', () => {
  it('answers the card summary built from the core reply', async () => {
    const reply: CoreWorkVolumeReply = {
      applicable: true,
      setting: { state: 'on', root: 'V:\\wt', copies: true, temp: true },
      volume: { fs: 'ReFS', label: 'Dev', freeBytes: 9e10, sizeBytes: 1e11, health: 'Healthy' },
      floorBytes: 5e9,
      verdict: { ok: true },
    };
    const app = Fastify();
    registerWorkVolumeRoutes(app, async () => reply, 'win32');
    const res = await app.inject({ method: 'GET', url: '/api/work-volume' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ state: 'ready', root: 'V:\\wt' });
    await app.close();
  });

  it('still answers 200 with core-down when the core is not reachable', async () => {
    const app = Fastify();
    registerWorkVolumeRoutes(
      app,
      async () => {
        throw new Error('no core entry');
      },
      'win32',
    );
    const res = await app.inject({ method: 'GET', url: '/api/work-volume' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ state: 'core-down', reason: 'no core entry' });
    await app.close();
  });

  it('off Windows answers not-needed without reading the core', async () => {
    const app = Fastify();
    registerWorkVolumeRoutes(
      app,
      async () => {
        throw new Error('the core must not be asked');
      },
      'linux',
    );
    const res = await app.inject({ method: 'GET', url: '/api/work-volume' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ state: 'not-needed', reason: null });
    await app.close();
  });
});
