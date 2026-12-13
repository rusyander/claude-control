import { afterEach, describe, expect, it } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { AppStore } from '../../../lib/app-store/app-store.ts';
import type { ServerContext } from '../../../context.ts';
import {
  ChatRunRegistry,
  type RunLike,
} from '../../../domains/chat/ChatRunRegistry/ChatRunRegistry.ts';
import { ChatSession } from '../../../domains/chat/ChatSession/ChatSession.ts';
import { sandboxRoot } from '../../../domains/chat/ChatArtifacts/ChatArtifacts.ts';
import { registerChatRunRoutes } from './run-routes.ts';

/**
 * Подтверждение доставки (15.1 ack): телефон теряет ОТВЕТ на запрос, который панель уже
 * приняла, и повторяет его. Повтор не должен ни дублировать работу, ни казаться отказом.
 * Две записи с телефона, где повтор раньше терялся: решение по запросу прав (второй вызов
 * получал `ok: false` — телефон показывал ошибку при доставленном решении) и
 * метка отправленного слова при перезапуске панели (прогон нового процесса брал то же
 * слово ещё раз).
 */

const CHAT = 'delivery-chat';

interface Stand {
  app: FastifyInstance;
  registry: ChatRunRegistry;
  session: ChatSession;
  prompts: string[];
}

const stands: Stand[] = [];
let root: string;
let rootMade = false;

afterEach(async () => {
  for (const stand of stands.splice(0)) {
    stand.registry.stopAll();
    await stand.app.close();
  }
  rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  rootMade = false;
  rmSync(join(sandboxRoot(), CHAT), { recursive: true, force: true });
});

/** Панель на общей папке данных: второй вызов — «панель перезапустилась». */
async function boot(): Promise<Stand> {
  if (!rootMade) {
    root = mkdtempSync(join(tmpdir(), 'cc-delivery-'));
    rootMade = true;
  }
  const appData = join(root, 'agentdeck');
  mkdirSync(appData, { recursive: true });
  mkdirSync(join(root, 'work'), { recursive: true });
  const prompts: string[] = [];
  const registry = new ChatRunRegistry((): RunLike => ({
    start: (options, onEvent) => {
      prompts.push(options.prompt);
      onEvent({ kind: 'session', sessionId: CHAT, model: '', tools: 0 });
      return Promise.resolve();
    },
    stop: () => undefined,
    steer: () => false,
  }));
  const ctx = {
    store: new AppStore(appData),
    location: {
      paths: {
        root,
        settings: join(root, 'settings.json'),
        settingsLocal: join(root, 'settings.local.json'),
        appData,
      },
    },
    backupDir: join(root, 'backups'),
    pricing: { current: () => ({ entries: [] }) },
    models: { current: () => ({ models: [] }) },
  } as unknown as ServerContext;
  const session = new ChatSession(registry);
  const app = Fastify();
  registerChatRunRoutes(app, ctx, registry, session);
  await app.ready();
  const stand = { app, registry, session, prompts };
  stands.push(stand);
  return stand;
}

const send = (stand: Stand, prompt: string, extra: Record<string, unknown> = {}) =>
  stand.app.inject({
    method: 'POST',
    url: '/api/chat/send',
    payload: { chatId: CHAT, prompt, projectPath: join(root, 'work'), ...extra },
  });

const decide = (stand: Stand, toolUseId: string, behavior: 'allow' | 'deny') =>
  stand.app.inject({
    method: 'POST',
    url: `/api/chat/${CHAT}/permission-decision`,
    payload: { toolUseId, behavior },
  });

async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 100 && !check(); i += 1) {
    await new Promise((done) => setTimeout(done, 20));
  }
}

describe('решение по запросу прав: повтор после потерянного ответа', () => {
  it('то же решение второй раз — ok, а не «запрос закрыт»', async () => {
    const stand = await boot();
    const reply = stand.session.requestPermission({
      runId: CHAT,
      toolName: 'Bash',
      input: { command: 'ls' },
      toolUseId: 'tu-1',
    });
    const first = await decide(stand, 'tu-1', 'allow');
    expect(first.statusCode).toBe(200);
    expect(first.json()).toEqual({ ok: true });
    await expect(reply).resolves.toMatchObject({ behavior: 'allow' });

    const again = await decide(stand, 'tu-1', 'allow');
    expect(again.statusCode).toBe(200);
    expect(again.json()).toMatchObject({ ok: true, duplicate: true });
  });

  it('другое решение по тому же запросу — отказ: второе слово не отменяет первое', async () => {
    const stand = await boot();
    void stand.session.requestPermission({
      runId: CHAT,
      toolName: 'Bash',
      input: { command: 'ls' },
      toolUseId: 'tu-2',
    });
    expect((await decide(stand, 'tu-2', 'allow')).statusCode).toBe(200);
    const opposite = await decide(stand, 'tu-2', 'deny');
    expect(opposite.json<{ ok?: boolean }>().ok).not.toBe(true);
  });

  it('запрос, которого панель не знала, — не принят, как раньше', async () => {
    const stand = await boot();
    const res = await decide(stand, 'never-asked', 'allow');
    expect(res.json<{ ok?: boolean }>().ok).not.toBe(true);
  });
});

describe('метка отправленного слова переживает перезапуск панели', () => {
  it('слово принято, панель перезапустилась, телефон досылает ту же метку: прогона нет', async () => {
    const before = await boot();
    expect((await send(before, 'первое', { clientId: 'phone-1' })).statusCode).toBe(200);
    await until(() => !before.registry.isRunning(CHAT));
    expect(before.prompts).toEqual(['первое']);

    // Новый процесс панели на той же папке данных: память прежнего пропала.
    const after = await boot();
    const again = await send(after, 'первое', { clientId: 'phone-1', automatic: true });
    expect(again.statusCode).toBe(202);
    expect(again.json()).toMatchObject({ steered: true, duplicate: true });
    expect(after.prompts).toEqual([]);
  });
});
