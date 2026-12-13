import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import type { ServerContext } from '../../../context.ts';
import { AppStore } from '../../../lib/app-store/app-store.ts';
import { BRIDGE_LOST_MS, OutsideRelay } from '../../../domains/chat/outside-relay/outside-relay.ts';
import { RELAY_HOOK_FILE } from '../../../domains/chat/outside-relay/outside-relay-install.ts';
import { writeSettings, writeToken } from '../../../domains/integrations/store/store.ts';
import { registerOutsideRelayRoutes, syncRelayHooks } from './outside-relay-routes.ts';

/**
 * Владелец 11.10: хуки пересылки — «из коробки». Переключатель и старт панели
 * сами приводят настройки Claude Code в соответствие: включено — три хука
 * стоят, выключено — сняты, чужие хуки человека целы. Всё — на временном файле.
 */

describe('Хуки пересылки следуют переключателю', () => {
  let dir: string;
  let settings: string;
  let store: AppStore;
  let ctx: ServerContext;
  let app: FastifyInstance;

  const relayEvents = (): string[] => {
    const hooks =
      (
        JSON.parse(readFileSync(settings, 'utf8')) as {
          hooks?: Record<string, { hooks: { command: string }[] }[]>;
        }
      ).hooks ?? {};
    return Object.entries(hooks)
      .filter(([, groups]) =>
        groups.some((group) => group.hooks.some((hook) => hook.command.includes(RELAY_HOOK_FILE))),
      )
      .map(([event]) => event)
      .sort();
  };
  const toggle = (enabled: boolean) =>
    app.inject({ method: 'PATCH', url: '/api/outside/relay', payload: { enabled } });

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'cc-relay-routes-'));
    settings = join(dir, 'settings.json');
    mkdirSync(join(dir, 'agentdeck'), { recursive: true });
    store = new AppStore(join(dir, 'agentdeck'));
    writeFileSync(
      settings,
      JSON.stringify({
        hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'mine' }] }] },
      }),
    );
    ctx = {
      location: { paths: { settings }, source: 'home', isValid: true },
      store,
      backupDir: undefined,
    } as unknown as ServerContext;
    app = Fastify();
    registerOutsideRelayRoutes(
      app,
      ctx,
      new OutsideRelay({ enabled: () => true, ownSession: () => false }),
      undefined,
      { covers: () => true },
    );
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('старт с включённой пересылкой вписывает три хука, чужой хук цел', () => {
    syncRelayHooks(ctx);
    expect(relayEvents()).toEqual(['PermissionRequest', 'PostToolUse', 'Stop']);
    expect(readFileSync(settings, 'utf8')).toContain('"mine"');
  });

  it('выключили — хуки сняты, включили — вернулись, состояние это говорит', async () => {
    syncRelayHooks(ctx);
    const off = await toggle(false);
    expect(off.json()).toMatchObject({ enabled: false, switchedOn: false, installed: false });
    expect(relayEvents()).toEqual([]);
    expect(readFileSync(settings, 'utf8')).toContain('"mine"');
    const on = await toggle(true);
    expect(on.json()).toMatchObject({ enabled: true, switchedOn: true, installed: true });
    expect(relayEvents()).toEqual(['PermissionRequest', 'PostToolUse', 'Stop']);
  });

  it('запись не удалась — ни старт, ни запрос не падают, состояние честное', async () => {
    // Каталог вместо файла: читатель настроек падает, как на битом диске.
    rmSync(settings);
    mkdirSync(settings);
    expect(() => syncRelayHooks(ctx)).not.toThrow();
    const on = await toggle(true);
    expect(on.statusCode).toBe(200);
    // Хуков нет — доставлять нечем: обещания нет, переключатель человека включён.
    expect(on.json()).toMatchObject({ enabled: false, switchedOn: true, installed: false });
  });

  it('каталога Claude нет — ни старт, ни переключатель не создают ~/.claude', async () => {
    // Первый запуск без Claude Code (выбран другой CLI): `detectClaudeLocation`
    // отдаёт `not-found` с путями в несуществующий `~/.claude`.
    const absent = join(dir, 'no-claude');
    ctx.location = {
      paths: { settings: join(absent, 'settings.json') },
      source: 'not-found',
      isValid: false,
    } as unknown as ServerContext['location'];
    syncRelayHooks(ctx);
    const on = await toggle(true);
    expect(existsSync(absent)).toBe(false);
    expect(on.json()).toMatchObject({ enabled: false, switchedOn: true, installed: false });
  });
});

describe('слежка за вызовом через /wait', () => {
  it('ожидание без пометки own=1 — слежка моста агента; с пометкой — хук панели, не в счёт', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cc-relay-watch-'));
    const ctx = {
      location: { paths: { settings: join(dir, 'settings.json') }, source: 'home', isValid: true },
      store: new AppStore(dir),
    } as unknown as ServerContext;
    const relay = new OutsideRelay({ enabled: () => true, ownSession: () => false });
    const app = Fastify();
    registerOutsideRelayRoutes(app, ctx, relay, () => undefined);
    await app.ready();
    try {
      const own = await app.inject({ url: '/api/outside/asks/t-own/wait?ms=1000&own=1' });
      expect(own.json()).toEqual({ state: 'unknown' });
      expect(relay.bridgeWatched('t-own')).toBe(false);
      const foreign = await app.inject({ url: '/api/outside/asks/t-own/wait?ms=3000' });
      expect(foreign.json()).toEqual({ state: 'unknown' });
      expect(relay.bridgeWatched('t-own')).toBe(true);
    } finally {
      await app.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('слежка моста открыта, пока длится его /wait; кончилась и не возобновилась BRIDGE_LOST_MS — мост потерян', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cc-relay-lost-'));
    const ctx = {
      location: { paths: { settings: join(dir, 'settings.json') }, source: 'home', isValid: true },
      store: new AppStore(dir),
    } as unknown as ServerContext;
    let now = 50_000;
    const relay = new OutsideRelay({
      enabled: () => true,
      ownSession: () => false,
      now: () => now,
    });
    relay.register({ toolUseId: 't-live', sessionId: 's1', toolName: 'Bash' });
    const app = Fastify();
    registerOutsideRelayRoutes(app, ctx, relay, () => undefined);
    await app.ready();
    try {
      const watching = app.inject({ url: '/api/outside/asks/t-live/wait?ms=1000' });
      await new Promise((done) => setTimeout(done, 300));
      now += BRIDGE_LOST_MS + 1;
      expect(relay.bridgeLost('t-live')).toBe(false);
      expect((await watching).json()).toEqual({ state: 'pending' });
      now += BRIDGE_LOST_MS - 1;
      expect(relay.bridgeLost('t-live')).toBe(false);
      now += 1;
      expect(relay.bridgeLost('t-live')).toBe(true);
    } finally {
      await app.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('конец хода сессии вне панели', () => {
  it('Stop без сообщений в очереди — «ход кончился»; шаг и Stop с сообщением — нет', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cc-relay-stop-'));
    const store = new AppStore(dir);
    const ctx = {
      location: { paths: { settings: join(dir, 'settings.json') }, source: 'home', isValid: true },
      store,
    } as unknown as ServerContext;
    const relay = new OutsideRelay({ enabled: () => true, ownSession: () => false });
    const ended: string[] = [];
    const app = Fastify();
    registerOutsideRelayRoutes(app, ctx, relay, (sessionId) => ended.push(sessionId));
    await app.ready();
    try {
      const take = (payload: object) =>
        app.inject({ method: 'POST', url: '/api/outside/messages/take', payload });
      await take({ sessionId: 's1', event: 'PostToolUse' });
      await take({ sessionId: 's1' });
      relay.queue('s2', 'ещё вот что');
      await take({ sessionId: 's2', event: 'Stop' });
      await take({ sessionId: 's3', event: 'Stop' });
      expect(ended).toEqual(['s3']);
    } finally {
      await app.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

/**
 * `enabled` на `GET /api/outside/relay` — обещание «вопросы и права сессий вне
 * панели доставлю я»: по нему чужой мост в Telegram (свой у агента) уступает,
 * если ответы из Telegram включены в настройке. Солгать «доставлю» — вопрос
 * потерян (мост замолчит, панель не пошлёт: тот же бот, вебхук, нет владельца);
 * переключатель человека — отдельное поле `switchedOn`. Ни токена, ни номера
 * чата в ответе.
 */
describe('обещание доставки на GET /api/outside/relay — enabled и switchedOn', () => {
  const TG_TOKEN = '987654321:AAFakeTokenForCoverageCheckOnly';
  const TG_CHAT = '55501234';
  let dir: string;
  let store: AppStore;
  let ctx: ServerContext;
  let app: FastifyInstance;
  let covers: () => boolean;
  let wanted: () => boolean;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'cc-relay-cover-'));
    const appData = join(dir, 'agentdeck');
    mkdirSync(appData, { recursive: true });
    const settings = join(dir, 'settings.json');
    writeFileSync(settings, '{}');
    store = new AppStore(appData);
    ctx = {
      location: { paths: { settings, appData }, source: 'home', isValid: true },
      store,
      backupDir: undefined,
    } as unknown as ServerContext;
    writeToken(appData, 'telegram', TG_TOKEN);
    writeSettings(store, 'telegram', {
      enabled: true,
      chatId: TG_CHAT,
      events: ['runError'],
    } as never);
    covers = () => true;
    wanted = () => true;
    app = Fastify();
    registerOutsideRelayRoutes(
      app,
      ctx,
      new OutsideRelay({ enabled: () => true, ownSession: () => false }),
      undefined,
      { covers: () => covers(), wanted: () => wanted() },
    );
    await app.ready();
    syncRelayHooks(ctx);
  });

  afterEach(async () => {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const relayState = async () => {
    const reply = await app.inject({ method: 'GET', url: '/api/outside/relay' });
    expect(reply.statusCode).toBe(200);
    expect(reply.body).not.toContain(TG_TOKEN);
    expect(reply.body).not.toContain(TG_CHAT);
    return reply.json() as { enabled: boolean; switchedOn: boolean; telegram?: unknown };
  };

  it('пересылка включена, ответы слушают бота — enabled и switchedOn true, поля telegram нет', async () => {
    const state = await relayState();
    expect(state).toMatchObject({ enabled: true, switchedOn: true });
    expect(state.telegram).toBeUndefined();
  });

  it('тот же бот: ответы включены, но не доставляют — enabled false, мост шлёт сам', async () => {
    covers = () => false;
    expect(await relayState()).toMatchObject({ enabled: false, switchedOn: true });
  });

  it('справка об ответах упала — enabled false: потерять вопрос хуже, чем прислать дважды', async () => {
    covers = () => {
      throw new Error('poller state unreadable');
    };
    expect(await relayState()).toMatchObject({ enabled: false, switchedOn: true });
  });

  it('ответы выключены в настройке — enabled true: мост их и не ждёт, уступать нечего', async () => {
    wanted = () => false;
    covers = () => false;
    expect(await relayState()).toMatchObject({ enabled: true, switchedOn: true });
  });

  it('пересылка выключена — enabled и switchedOn false', async () => {
    await app.inject({ method: 'PATCH', url: '/api/outside/relay', payload: { enabled: false } });
    expect(await relayState()).toMatchObject({ enabled: false, switchedOn: false });
  });

  it('хуки пересылки не встали — enabled false: вопрос до панели не дойдёт', async () => {
    writeFileSync(ctx.location.paths.settings, '{}');
    expect(await relayState()).toMatchObject({
      enabled: false,
      switchedOn: true,
      installed: false,
    });
  });

  /**
   * Чужой мост в Telegram ждёт ответа 800 мс, потом шлёт вопрос сам — опоздание даёт
   * два сообщения. Огромный файл настроек (тысячи хуков, мегабайты) не тормозит ответ:
   * он из памяти, файл разбирается только после перемены.
   */
  it('огромный файл настроек: GET отвечает из памяти, каждый ответ короче 100 мс, перемена видна сразу', async () => {
    const file = ctx.location.paths.settings;
    const current = JSON.parse(readFileSync(file, 'utf8')) as {
      hooks: Record<string, unknown[]>;
    };
    // 2000 хуков: разбор одного такого файла — ~0,3 с (замер 15.11), кэш отвечает за доли мс.
    const filler = Array.from({ length: 2_000 }, (_, n) => ({
      matcher: `Tool${n}`,
      hooks: [
        { type: 'command', command: `node C:/tools/filler-${n}.mjs --flag ${'x'.repeat(40)}` },
      ],
    }));
    current.hooks.PreToolUse = [...(current.hooks.PreToolUse ?? []), ...filler];
    writeFileSync(file, JSON.stringify(current));
    expect(await relayState()).toMatchObject({ enabled: true, installed: true });
    const took: number[] = [];
    for (let n = 0; n < 20; n++) {
      const started = performance.now();
      await relayState();
      took.push(performance.now() - started);
    }
    expect(Math.max(...took)).toBeLessThan(100);
    writeFileSync(file, '{}');
    expect(await relayState()).toMatchObject({ enabled: false, installed: false });
  }, 60_000);

  it('проводки ответов нет совсем — enabled false: по умолчанию обещание не даётся', async () => {
    const bare = Fastify();
    registerOutsideRelayRoutes(
      bare,
      ctx,
      new OutsideRelay({ enabled: () => true, ownSession: () => false }),
    );
    await bare.ready();
    const state = (await bare.inject({ method: 'GET', url: '/api/outside/relay' })).json();
    expect(state).toMatchObject({ enabled: false, switchedOn: true, installed: true });
    await bare.close();
  });
});

describe('решение и отпускание запроса: тело маршрутов', () => {
  let app: FastifyInstance;
  let relay: OutsideRelay;
  let dir: string;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'cc-relay-body-'));
    const ctx = {
      location: { paths: { settings: join(dir, 'settings.json') }, source: 'home', isValid: true },
      store: new AppStore(dir),
    } as unknown as ServerContext;
    relay = new OutsideRelay({ enabled: () => true, ownSession: () => false });
    app = Fastify();
    registerOutsideRelayRoutes(app, ctx, relay);
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const bash = (toolUseId: string) =>
    relay.register({ toolUseId, sessionId: 's1', toolName: 'Bash', input: { command: 'ls' } });

  it('отпустили с {by:"pc"} — причина записана; иное тело — «в другом месте»', async () => {
    bash('b1');
    bash('b2');
    bash('b3');
    const post = (id: string, payload?: object) =>
      app.inject({
        method: 'POST',
        url: `/api/outside/asks/${id}/release`,
        ...(payload ? { payload } : {}),
      });
    expect((await post('b1', { by: 'pc' })).json()).toEqual({ ok: true });
    await post('b2', { by: 'hacker' });
    await post('b3');
    expect(relay.endedOf('b1')?.by).toBe('pc');
    expect(relay.endedOf('b2')?.by).toBe('elsewhere');
    expect(relay.endedOf('b3')?.by).toBe('elsewhere');
  });

  it('свой ответ владельца доходит до хука; длиннее 2000 знаков — 400, запрос ждёт дальше', async () => {
    bash('b1');
    const answer = (payload: object) =>
      app.inject({ method: 'POST', url: '/api/outside/asks/b1/answer', payload });
    expect((await answer({ behavior: 'deny', message: 'x'.repeat(2001) })).statusCode).toBe(400);
    expect(relay.isPending('b1')).toBe(true);
    expect((await answer({ behavior: 'deny', message: 'не трогай прод' })).statusCode).toBe(200);
    await expect(relay.wait('b1')).resolves.toEqual({
      state: 'decided',
      behavior: 'deny',
      message: 'не трогай прод',
    });
  });
});
