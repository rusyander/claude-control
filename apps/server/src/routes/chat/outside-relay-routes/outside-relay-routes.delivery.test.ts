import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import type { ServerContext } from '../../../context.ts';
import { AppStore } from '../../../lib/app-store/app-store.ts';
import { OutsideRelay } from '../../../domains/chat/outside-relay/outside-relay.ts';
import { registerOutsideRelayRoutes } from './outside-relay-routes.ts';

/**
 * Подтверждение доставки (15.1 ack): телефон потерял ответ на `POST /api/outside/messages`,
 * хотя панель сообщение уже поставила в очередь сессии, и шлёт то же сообщение ещё раз.
 * Хук отдал бы агенту обе копии — человек, написавший одно слово, получил бы два.
 */
describe('сообщение с телефона в сессию вне панели: повтор той же метки', () => {
  let dir: string;
  let app: FastifyInstance;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'cc-relay-delivery-'));
    const appData = join(dir, 'agentdeck');
    mkdirSync(appData, { recursive: true });
    const settings = join(dir, 'settings.json');
    writeFileSync(settings, '{}');
    const store = new AppStore(appData);
    store.setOutsideRelay(true);
    const ctx = {
      location: { paths: { settings }, source: 'home', isValid: true },
      store,
      backupDir: undefined,
    } as unknown as ServerContext;
    app = Fastify();
    registerOutsideRelayRoutes(
      app,
      ctx,
      new OutsideRelay({ enabled: () => true, ownSession: () => false }),
    );
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const post = (payload: object) =>
    app.inject({ method: 'POST', url: '/api/outside/messages', payload });
  const list = async () =>
    (await app.inject({ method: 'GET', url: '/api/outside/messages?sessionId=s1' })).json<{
      messages: { id: string; text: string }[];
    }>().messages;

  it('та же метка — одно сообщение в очереди, второй ответ называет его же id', async () => {
    const first = await post({ sessionId: 's1', text: 'проверь тесты', clientId: 'out-1' });
    const again = await post({ sessionId: 's1', text: 'проверь тесты', clientId: 'out-1' });

    expect(first.statusCode).toBe(200);
    expect(again.statusCode).toBe(200);
    expect(again.json()).toMatchObject({ id: first.json<{ id: string }>().id, duplicate: true });
    expect(await list()).toHaveLength(1);
  });

  it('другая метка или без метки — отдельные сообщения, как раньше', async () => {
    await post({ sessionId: 's1', text: 'раз', clientId: 'out-1' });
    await post({ sessionId: 's1', text: 'два', clientId: 'out-2' });
    await post({ sessionId: 's1', text: 'три' });
    await post({ sessionId: 's1', text: 'три' });
    expect((await list()).map((message) => message.text)).toEqual(['раз', 'два', 'три', 'три']);
  });

  it('метка той же сессии не гасит такую же в другой', async () => {
    await post({ sessionId: 's1', text: 'раз', clientId: 'out-1' });
    const other = await post({ sessionId: 's2', text: 'раз', clientId: 'out-1' });
    expect(other.json()).not.toMatchObject({ duplicate: true });
  });
});
