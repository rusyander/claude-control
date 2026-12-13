import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ChatInbox, InboxChat } from '@agentdeck/contracts/chat-inbox';
import { OutsideRelay } from '../../chat/outside-relay/outside-relay.ts';
import { applyAnswer } from './apply.ts';
import { collectPendingAsks } from './collect.ts';
import { itemText } from './compose.ts';
import { createRelayTrace, relayTraceFileOf } from './relay-trace.ts';
import { TelegramAnswersService, type AnswersServiceDeps } from './service.ts';
import { AnswersStore } from './store.ts';
import type { BotUpdate, PendingAskItem, Vanished } from './telegram-answers.types.ts';

/**
 * Паритет с личным мостом владельца в Telegram (план telegram-parity): вопрос,
 * который держит хук панели (терминал, VS Code), уходит сразу и своим
 * сообщением; право хука можно отклонить своим текстом; ответ в окне на
 * компьютере закрывает сообщение за одну сверку; вопрос субагента помечен;
 * вехи пишутся следом без содержимого.
 *
 * @covers apps/server/src/domains/notify/telegram-answers/service.ts
 * @covers apps/server/src/domains/notify/telegram-answers/compose.ts
 */

const TOKEN = '123456789:AAHfakefakefakefakefakefakefakefake';
const OWNER = 4242;

interface Call {
  method: string;
  body: Record<string, unknown>;
}

function fakeBot() {
  const calls: Call[] = [];
  let nextMessageId = 100;
  const ok = (result: unknown) => new Response(JSON.stringify({ ok: true, result }));
  const fetchStub = vi.fn(async (url: string, init?: RequestInit) => {
    const method = String(url).split('/').pop()!;
    const body: Record<string, unknown> = JSON.parse(String(init?.body ?? '{}'));
    calls.push({ method, body });
    switch (method) {
      case 'getMe':
        return ok({ id: 123456789, username: 'deck_bot' });
      case 'getWebhookInfo':
        return ok({ url: '' });
      case 'getUpdates':
        return new Promise<Response>((_, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
        });
      case 'sendMessage':
        nextMessageId += 1;
        return ok({ message_id: nextMessageId, chat: { id: OWNER } });
      default:
        return ok(true);
    }
  });
  return { calls, fetchStub };
}

function chat(over: Partial<InboxChat> = {}): InboxChat {
  return {
    id: 'sess-vs',
    sessionId: 'sess-vs',
    title: 'Миграция базы',
    project: 'shop',
    projectPath: 'C:/work/shop',
    isSandbox: false,
    status: 'waiting',
    running: true,
    outside: true,
    client: 'vscode',
    updatedAt: '2026-11-15T10:00:00.000Z',
    asks: [],
    ...over,
  };
}

const inboxOf = (chats: InboxChat[]): ChatInbox => ({
  generatedAt: '2026-11-15T10:00:00.000Z',
  chats,
});
const collectOf = (inbox: ChatInbox) => collectPendingAsks({ inbox, defaultCli: 'Claude Code' });

const relayPermissionAsk = (toolUseId: string, askedAt: string, agentId?: string) => ({
  kind: 'permission' as const,
  key: `r:${toolUseId}`,
  toolUseId,
  toolName: 'Bash',
  input: { command: 'pnpm db:migrate', description: 'Применить миграции' },
  askedAt,
  relay: true,
  ...(agentId ? { agentId } : {}),
});

describe('сбор: вопрос хука — сразу и своим сообщением, субагент помечен', () => {
  it('право и вопрос хука: immediate и solo; право панели — по-прежнему ждёт afterMinutes', () => {
    const items = collectOf(
      inboxOf([
        chat({
          asks: [
            relayPermissionAsk('tu-r1', '2026-11-15T10:00:00.000Z', 'a1b2'),
            {
              kind: 'question',
              key: 'q:tu-q1:0',
              toolUseId: 'tu-q1',
              index: 0,
              total: 1,
              question: { question: 'Какую ветку?', options: [{ label: 'main' }] },
              askedAt: '2026-11-15T10:00:00.000Z',
              relay: true,
            },
          ],
        }),
        chat({
          id: 'sess-panel',
          sessionId: 'sess-panel',
          runKey: 'run-1',
          outside: false,
          client: 'panel',
          asks: [
            {
              kind: 'permission',
              key: 'p:tu-p1',
              toolUseId: 'tu-p1',
              toolName: 'Bash',
              input: { command: 'ls' },
              askedAt: '2026-11-15T10:00:00.000Z',
            },
          ],
        }),
      ]),
    );
    const byKey = new Map(items.map((item) => [item.key, item]));
    expect(byKey.get('rp:tu-r1')).toMatchObject({ immediate: true, solo: true });
    expect(byKey.get('rp:tu-r1')!.source.subagent).toBe(true);
    expect(byKey.get('rq:tu-q1')).toMatchObject({ immediate: true, solo: true });
    expect(byKey.get('rq:tu-q1')!.source.subagent).toBeUndefined();
    const panel = byKey.get('p:run-1:tu-p1')!;
    expect(panel.immediate).toBe(false);
    expect(panel.solo).toBeUndefined();
  });

  it('первая строка вопроса субагента — «· субагент» после имени сессии', () => {
    const [item] = collectOf(
      inboxOf([chat({ asks: [relayPermissionAsk('tu-r1', '2026-11-15T10:00:00.000Z', 'a1')] })]),
    );
    expect(itemText(item!)).toContain('VS Code · Миграция базы · субагент');
    const [plain] = collectOf(
      inboxOf([chat({ asks: [relayPermissionAsk('tu-r2', '2026-11-15T10:00:00.000Z')] })]),
    );
    expect(itemText(plain!)).not.toContain('субагент');
  });
});

describe('ответы из Telegram: вопросы хука', () => {
  let service: TelegramAnswersService | undefined;
  let dir: string | undefined;
  afterEach(() => {
    service?.stop();
    service = undefined;
    vi.unstubAllGlobals();
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  let now = Date.parse('2026-11-15T10:10:00.000Z');

  async function make(
    over: Partial<AnswersServiceDeps> & { items: () => PendingAskItem[]; afterMinutes?: number },
  ) {
    const bot = fakeBot();
    vi.stubGlobal('fetch', bot.fetchStub);
    const store = new AnswersStore();
    store.setSettings({
      enabled: true,
      afterMinutes: over.afterMinutes ?? 0,
      ownerId: String(OWNER),
    });
    const apply = vi.fn(async (..._args: unknown[]) => ({ ok: true as const }));
    service = new TelegramAnswersService({
      store,
      token: () => TOKEN,
      agentBotIds: () => new Set(),
      collect: async () => over.items(),
      apply,
      vanished: () => ({ kind: 'stale' }),
      log: () => undefined,
      now: () => now,
      scanMs: 3_600_000,
      coalesceMs: 60_000,
      sendGraceMs: 0,
      startupGraceMs: 0,
      ...over,
    });
    await service.restart();
    return { bot, store, apply, service };
  }

  const sends = (bot: ReturnType<typeof fakeBot>) =>
    bot.calls.filter((call) => call.method === 'sendMessage');
  const keyboardOfSend = (call: Call) =>
    (call.body.reply_markup as { inline_keyboard: { text: string; callback_data: string }[][] })
      .inline_keyboard;
  const lastEdit = (bot: ReturnType<typeof fakeBot>) =>
    bot.calls.filter((call) => call.method === 'editMessageText').pop();
  const press = (data: string, messageId: number): BotUpdate => ({
    update_id: 1,
    callback_query: {
      id: 'cb',
      from: { id: OWNER },
      data,
      message: { message_id: messageId, chat: { id: OWNER } },
    },
  });

  it('afterMinutes 3, сводка ушла 10 с назад — право хука уходит в следующую сверку своим сообщением с кнопками', async () => {
    now = Date.parse('2026-11-15T10:10:00.000Z');
    const chats: InboxChat[] = [
      chat({
        id: 'sess-panel',
        sessionId: 'sess-panel',
        runKey: 'run-1',
        outside: false,
        client: 'panel',
        asks: [
          {
            kind: 'permission',
            key: 'p:old',
            toolUseId: 'old',
            toolName: 'Bash',
            input: { command: 'ls' },
            askedAt: '2026-11-15T10:00:00.000Z',
          },
        ],
      }),
    ];
    const { bot, service: svc } = await make({
      afterMinutes: 3,
      items: () => collectOf(inboxOf(chats)),
    });
    await svc.scan();
    expect(sends(bot)).toHaveLength(1);
    now += 10_000;
    chats.push(chat({ asks: [relayPermissionAsk('tu-r1', new Date(now).toISOString())] }));
    await svc.scan();
    expect(sends(bot)).toHaveLength(2);
    const solo = sends(bot)[1]!;
    expect(String(solo.body.text)).toContain('Применить миграции');
    expect(String(solo.body.text)).not.toContain('1 · ');
    expect(keyboardOfSend(solo).map((row) => row.map((button) => button.text))).toEqual([
      ['✅ Разрешить', '⛔ Запретить'],
      ['✍️ Свой ответ'],
    ]);
  });

  it('два вопроса хука — два сообщения, по одному ожиданию в каждом', async () => {
    now = Date.parse('2026-11-15T10:10:00.000Z');
    const at = new Date(now).toISOString();
    const {
      bot,
      store,
      service: svc,
    } = await make({
      afterMinutes: 3,
      items: () =>
        collectOf(
          inboxOf([
            chat({ asks: [relayPermissionAsk('tu-a', at), relayPermissionAsk('tu-b', at)] }),
          ]),
        ),
    });
    await svc.scan();
    expect(sends(bot)).toHaveLength(2);
    expect(store.messages().map((message) => message.items.length)).toEqual([1, 1]);
  });

  it('вопрос чата панели 10 с от роду при afterMinutes 3 — ещё ждёт', async () => {
    now = Date.parse('2026-11-15T10:10:00.000Z');
    const { bot, service: svc } = await make({
      afterMinutes: 3,
      items: () =>
        collectOf(
          inboxOf([
            chat({
              id: 'sess-panel',
              sessionId: 'sess-panel',
              runKey: 'run-1',
              outside: false,
              client: 'panel',
              asks: [
                {
                  kind: 'permission',
                  key: 'p:x',
                  toolUseId: 'x',
                  toolName: 'Bash',
                  input: { command: 'ls' },
                  askedAt: new Date(now - 10_000).toISOString(),
                },
              ],
            }),
          ]),
        ),
    });
    await svc.scan();
    expect(sends(bot)).toHaveLength(0);
  });

  it('ответ в окне на компьютере — сообщение закрыто «✅ Отвечено на компьютере» в ту же сверку', async () => {
    now = Date.parse('2026-11-15T10:10:00.000Z');
    let items = collectOf(
      inboxOf([chat({ asks: [relayPermissionAsk('tu-pc', new Date(now).toISOString())] })]),
    );
    const ended = new Map<string, Vanished>();
    const { bot, service: svc } = await make({
      items: () => items,
      // Пауза сверки и тишина после старта — настоящие: закрыть сразу может только `onComputer`.
      confirmMissingMs: 15_000,
      startupGraceMs: 45_000,
      vanished: (target) =>
        ('toolUseId' in target && ended.get(target.toolUseId)) || { kind: 'stale' },
    });
    await svc.scan();
    expect(sends(bot)).toHaveLength(1);
    items = [];
    ended.set('tu-pc', { kind: 'onComputer', at: now });
    now += 1_000;
    await svc.scan();
    expect(String(lastEdit(bot)?.body.text)).toContain('✅ Отвечено на компьютере');
  });

  it('хук отпустил запрос ответом в окне — сообщение закрыто толчком сверки за ≤1,5 с, без расписания; пачка отпусканий — одна сверка', async () => {
    now = Date.parse('2026-11-15T10:10:00.000Z');
    const relay = new OutsideRelay({
      enabled: () => true,
      ownSession: () => false,
      // Та же связка, что в сборке сервера: отпускание толкает сверку ответов.
      onReleased: () => svc.kick(),
    });
    for (const id of ['tu-k1', 'tu-k2']) {
      relay.register({ toolUseId: id, sessionId: 'sess-out', toolName: 'Bash', input: {} });
    }
    let collects = 0;
    const askedAt = new Date(now).toISOString();
    const { bot, service: svc } = await make({
      items: () => {
        collects += 1;
        return collectOf(
          inboxOf([
            chat({
              asks: relay.pending().map((ask) => relayPermissionAsk(ask.toolUseId, askedAt)),
            }),
          ]),
        );
      },
      // Расписание сверки — час: закрыть за полторы секунды может только толчок.
      scanMs: 3_600_000,
      confirmMissingMs: 15_000,
      vanished: (target) => {
        const end = 'toolUseId' in target ? relay.endedOf(target.toolUseId) : undefined;
        return end?.by === 'pc' ? { kind: 'onComputer', at: end.at } : { kind: 'stale' };
      },
    });
    await svc.scan();
    expect(sends(bot)).toHaveLength(2);
    const before = collects;

    const releasedAt = Date.now();
    relay.release('tu-k1', 'pc');
    relay.release('tu-k2', 'pc');
    let closed = 0;
    while (Date.now() - releasedAt < 3_000) {
      closed = bot.calls.filter(
        (call) =>
          call.method === 'editMessageText' &&
          String(call.body.text).includes('✅ Отвечено на компьютере'),
      ).length;
      if (closed === 2) break;
      await new Promise((done) => setTimeout(done, 20));
    }
    const closedMs = Date.now() - releasedAt;
    expect(closed).toBe(2);
    expect(closedMs).toBeLessThanOrEqual(1_500);
    // Два отпускания в окне склейки — одна сверка, а не две.
    expect(collects - before).toBe(1);
  });

  it('толчок сверки при выключенном опросе ничего не делает', async () => {
    const off = new TelegramAnswersService({
      store: new AnswersStore(),
      token: () => undefined,
      agentBotIds: () => new Set(),
      collect: async () => {
        throw new Error('сверка без опроса');
      },
      apply: async () => ({ ok: true as const }),
      vanished: () => ({ kind: 'stale' }),
      log: () => undefined,
    });
    expect(() => off.kick()).not.toThrow();
    await new Promise((done) => setTimeout(done, 300));
    expect(off.status().state).toBe('off');
  });

  it('пропажа без ответа в окне — прежняя пауза сверки, а не мгновенное закрытие', async () => {
    now = Date.parse('2026-11-15T10:10:00.000Z');
    let items = collectOf(
      inboxOf([chat({ asks: [relayPermissionAsk('tu-x', new Date(now).toISOString())] })]),
    );
    const { bot, service: svc } = await make({
      items: () => items,
      confirmMissingMs: 15_000,
    });
    await svc.scan();
    items = [];
    now += 1_000;
    await svc.scan();
    expect(lastEdit(bot)).toBeUndefined();
  });

  it('«✍️ Свой ответ» на право хука — подсказка, ответ на неё уходит отказом с текстом', async () => {
    now = Date.parse('2026-11-15T10:10:00.000Z');
    const items = collectOf(
      inboxOf([chat({ asks: [relayPermissionAsk('tu-c', new Date(now).toISOString())] })]),
    );
    const { bot, store, apply, service: svc } = await make({ items: () => items });
    await svc.scan();
    const sent = sends(bot)[0]!;
    const custom = keyboardOfSend(sent)[1]![0]!;
    const messageId = store.messages()[0]!.messageId;
    await svc.handleUpdate(press(custom.callback_data, messageId));
    const prompt = sends(bot)[1]!;
    expect(prompt.body.reply_markup).toMatchObject({ force_reply: true });
    const promptId = store.messages()[0]!.items[0]!.customPrompt!;
    await svc.handleUpdate({
      update_id: 2,
      message: {
        message_id: 900,
        chat: { id: OWNER },
        from: { id: OWNER },
        text: 'Сначала прогони тесты',
        reply_to_message: { message_id: promptId },
      },
    });
    expect(apply).toHaveBeenCalledTimes(1);
    expect(apply.mock.calls[0]![0]).toEqual({ kind: 'relayPermission', toolUseId: 'tu-c' });
    expect(apply.mock.calls[0]![1]).toEqual({
      kind: 'decision',
      behavior: 'deny',
      message: 'Сначала прогони тесты',
    });
    expect(String(lastEdit(bot)!.body.text)).toContain('⛔ Ответ: Сначала прогони тесты');
  });

  // Ревью F3 (мутант R2): поток вопросов хука не заливает чат — за сверку не больше `maxItems` своих сообщений.
  it('пять прав хука при maxItems 2 — за сверку два сообщения, остальные — в следующие', async () => {
    now = Date.parse('2026-11-15T10:10:00.000Z');
    const askedAt = new Date(now).toISOString();
    const items = collectOf(
      inboxOf([
        chat({
          asks: ['f1', 'f2', 'f3', 'f4', 'f5'].map((id) => relayPermissionAsk(`tu-${id}`, askedAt)),
        }),
      ]),
    );
    const { bot, service: svc } = await make({ items: () => items, maxItems: 2 });
    await svc.scan();
    expect(sends(bot)).toHaveLength(2);
    await svc.scan();
    expect(sends(bot)).toHaveLength(4);
    await svc.scan();
    expect(sends(bot)).toHaveLength(5);
  });

  // Ревью F3 (мутант R3): ответ на чужое сообщение бота — не «Свой ответ» к праву хука.
  it('ответ на другое сообщение при открытой подсказке «Свой ответ» — право хука не отказано', async () => {
    now = Date.parse('2026-11-15T10:10:00.000Z');
    const items = collectOf(
      inboxOf([chat({ asks: [relayPermissionAsk('tu-o', new Date(now).toISOString())] })]),
    );
    const { bot, store, apply, service: svc } = await make({ items: () => items });
    await svc.scan();
    const custom = keyboardOfSend(sends(bot)[0]!)[1]![0]!;
    await svc.handleUpdate(press(custom.callback_data, store.messages()[0]!.messageId));
    const promptId = store.messages()[0]!.items[0]!.customPrompt!;
    await svc.handleUpdate({
      update_id: 3,
      message: {
        message_id: 901,
        chat: { id: OWNER },
        from: { id: OWNER },
        text: 'Это про другое',
        reply_to_message: { message_id: promptId + 1000 },
      },
    });
    expect(apply).not.toHaveBeenCalled();
    expect(store.messages()[0]!.items[0]!.state).toBe('open');
  });

  /**
   * Ревью F2, 15.11.2026: окно и Telegram ответили разом, CLI взял окно, а
   * сообщение называло решение телефона («⛔ Запрещено»), пока вызов шёл. Сверка
   * с транскриптом (`vanished` → `onComputer`) переписывает строку итога.
   */
  it('окно выиграло у нажатия — строка итога «✅ Отвечено на компьютере» вместо «⛔ Запрещено»', async () => {
    now = Date.parse('2026-11-15T10:10:00.000Z');
    const items = collectOf(
      inboxOf([chat({ asks: [relayPermissionAsk('tu-w', new Date(now).toISOString())] })]),
    );
    const ended = new Map<string, Vanished>();
    const {
      bot,
      store,
      service: svc,
    } = await make({
      items: () => items,
      vanished: (target) =>
        ('toolUseId' in target && ended.get(target.toolUseId)) || { kind: 'stale' },
    });
    await svc.scan();
    const deny = keyboardOfSend(sends(bot)[0]!)
      .flat()
      .find((button) => button.text.includes('Запретить'))!;
    await svc.handleUpdate(press(deny.callback_data, store.messages()[0]!.messageId));
    expect(String(lastEdit(bot)!.body.text)).toContain('⛔ Запрещено');
    ended.set('tu-w', { kind: 'onComputer', at: now + 500 });
    now += 1_000;
    await svc.scan();
    const closed = String(lastEdit(bot)!.body.text);
    expect(closed).toContain('✅ Отвечено на компьютере');
    expect(closed).not.toContain('Запрещено');
    expect(store.messages()[0]!.items[0]!.outcome).toContain('Отвечено на компьютере');
  });

  // Повторная проверка R-2: та же гонка на вопросе хука — ответ телефона не остаётся в сообщении.
  it('окно ответило на вопрос раньше нажатия — строка итога «✅ Отвечено на компьютере» вместо ответа телефона', async () => {
    now = Date.parse('2026-11-15T10:10:00.000Z');
    const items = collectOf(
      inboxOf([
        chat({
          asks: [
            {
              kind: 'question',
              key: 'q:tu-q:0',
              toolUseId: 'tu-q',
              index: 0,
              total: 1,
              question: {
                question: 'Какой стенд?',
                options: [{ label: 'Первый' }, { label: 'Второй' }],
              },
              askedAt: new Date(now).toISOString(),
              relay: true,
            },
          ],
        }),
      ]),
    );
    const ended = new Map<string, Vanished>();
    const {
      bot,
      store,
      apply,
      service: svc,
    } = await make({
      items: () => items,
      vanished: (target) =>
        ('toolUseId' in target && ended.get(target.toolUseId)) || { kind: 'stale' },
    });
    await svc.scan();
    const second = keyboardOfSend(sends(bot)[0]!)
      .flat()
      .find((button) => button.text.includes('Второй'))!;
    await svc.handleUpdate(press(second.callback_data, store.messages()[0]!.messageId));
    expect(apply).toHaveBeenCalledTimes(1);
    const phoneLine = store.messages()[0]!.items[0]!.outcome!;
    expect(phoneLine).toContain('Второй');
    ended.set('tu-q', { kind: 'onComputer', at: now + 500 });
    now += 1_000;
    await svc.scan();
    expect(store.messages()[0]!.items[0]!.outcome).toContain('Отвечено на компьютере');
    expect(String(lastEdit(bot)!.body.text)).toContain('✅ Отвечено на компьютере');
    expect(String(lastEdit(bot)!.body.text)).not.toContain(phoneLine);
  });

  it('решение телефона применено — строка итога остаётся, лишних правок нет; сверка кончается по сроку', async () => {
    now = Date.parse('2026-11-15T10:10:00.000Z');
    const items = collectOf(
      inboxOf([chat({ asks: [relayPermissionAsk('tu-a', new Date(now).toISOString())] })]),
    );
    const ended = new Map<string, Vanished>();
    const {
      bot,
      store,
      service: svc,
    } = await make({
      items: () => items,
      vanished: (target) =>
        ('toolUseId' in target && ended.get(target.toolUseId)) || { kind: 'stale' },
    });
    await svc.scan();
    const deny = keyboardOfSend(sends(bot)[0]!)
      .flat()
      .find((button) => button.text.includes('Запретить'))!;
    await svc.handleUpdate(press(deny.callback_data, store.messages()[0]!.messageId));
    const edits = () => bot.calls.filter((call) => call.method === 'editMessageText').length;
    const after = edits();
    now += 5_000;
    await svc.scan();
    expect(edits()).toBe(after);
    // Срок сверки вышел — поздний «на компьютере» уже не переписывает применённое.
    now += 10 * 60_000;
    await svc.scan();
    ended.set('tu-a', { kind: 'onComputer', at: now });
    now += 1_000;
    await svc.scan();
    expect(edits()).toBe(after);
    expect(store.messages()[0]!.items[0]!.outcome).toContain('Запрещено');
  });

  it('след одного вопроса: 4 вехи, без текста, ввода и токена', async () => {
    now = Date.parse('2026-11-15T10:10:00.000Z');
    dir = mkdtempSync(join(tmpdir(), 'relay-trace-'));
    const appData = dir;
    const trace = createRelayTrace(
      () => appData,
      () => now,
    );
    const relay = new OutsideRelay({
      enabled: () => true,
      ownSession: () => false,
      trace,
      now: () => now,
    });
    relay.register({
      toolUseId: 'toolu_secretive_0001',
      sessionId: 'sess-vs-abcdef123',
      toolName: 'Bash',
      input: { command: `curl -H "Authorization: Bearer ${TOKEN}" https://tracker.example.com` },
    });
    const items = collectOf(
      inboxOf([
        chat({
          asks: [{ ...relayPermissionAsk('toolu_secretive_0001', new Date(now).toISOString()) }],
        }),
      ]),
    );
    const { bot, store, service: svc } = await make({ items: () => items, trace });
    await svc.scan();
    const allow = keyboardOfSend(sends(bot)[0]!)[0]![0]!;
    await svc.handleUpdate(press(allow.callback_data, store.messages()[0]!.messageId));
    const lines = readFileSync(relayTraceFileOf(appData), 'utf8').trim().split('\n');
    const events = lines.map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(events.map((event) => event.event)).toEqual([
      'registered',
      'sent',
      'pressed',
      'decided',
    ]);
    for (const event of events) {
      expect(Object.keys(event).sort()).toEqual(
        expect.arrayContaining(['at', 'event', 'toolUseId8']),
      );
      expect(event).not.toHaveProperty('text');
      expect(event).not.toHaveProperty('input');
      expect(event).not.toHaveProperty('token');
    }
    const raw = lines.join('\n');
    expect(raw).not.toContain(TOKEN);
    expect(raw).not.toContain('curl');
    expect(raw).not.toContain('Применить');
    expect(events[0]).toMatchObject({ toolUseId8: 'toolu_se', session8: 'sess-vs-' });
  });
});

describe('применение: свой ответ на право хука', () => {
  it('отказ с текстом уходит маршрутом хука вместе с текстом; без текста — как прежде', async () => {
    const posted: unknown[] = [];
    const deps = {
      clientId: 'tg-1',
      runParams: () => undefined,
      inject: async (request: { payload?: unknown }) => {
        posted.push(request.payload);
        return { statusCode: 200, body: '{"ok":true}' };
      },
    };
    const target = { kind: 'relayPermission' as const, toolUseId: 'tu-1' };
    await applyAnswer(
      target,
      { kind: 'decision', behavior: 'deny', message: 'Не трогай базу' },
      deps,
    );
    await applyAnswer(target, { kind: 'decision', behavior: 'deny' }, deps);
    expect(posted).toEqual([{ behavior: 'deny', message: 'Не трогай базу' }, { behavior: 'deny' }]);
  });
});
