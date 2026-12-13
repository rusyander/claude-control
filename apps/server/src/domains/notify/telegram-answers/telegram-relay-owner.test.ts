import { afterEach, describe, expect, it, vi } from 'vitest';
import { callHtml } from './bot-api.ts';
import {
  BRIDGE_CONFIRM_MS,
  confirmYield,
  CoverLog,
  OWNER_LEFT_MS,
  OWNER_WINDOW_MS,
  relayOwner,
} from './relay-owner.ts';
import type { RelayTraceFacts, RelayTraceMilestone } from './relay-trace.ts';
import { TelegramAnswersService } from './service.ts';
import { AnswersStore } from './store.ts';
import type { PendingAskItem, Vanished } from './telegram-answers.types.ts';

/**
 * Один отправитель на вопрос хука, когда рядом стоит свой мост агента в Telegram (ревью
 * переделки, N2–N4). Мост решает по `GET /api/outside/relay` в момент вопроса; панель
 * судит тот же вопрос по журналу «покрываю» вокруг регистрации и шлёт его, только если
 * мост мог уступить. Сбой опроса, сбой отправки и 409 не дают ни дубля, ни тишины.
 *
 * @covers apps/server/src/domains/notify/telegram-answers/service.ts
 * @covers apps/server/src/domains/notify/telegram-answers/relay-owner.ts
 * @covers apps/server/src/domains/notify/telegram-answers/bot-api.ts
 */

const TOKEN = '123456789:AAHfakefakefakefakefakefakefakefake';
const OWNER = 4242;
const T0 = Date.parse('2026-10-25T10:00:00.000Z');

type Reply = () => Response | Promise<Response>;

function fakeBot() {
  const calls: { method: string; body: Record<string, unknown> }[] = [];
  const queue: Record<string, Reply[]> = {};
  let id = 100;
  const ok = (result: unknown) => new Response(JSON.stringify({ ok: true, result }));
  const fetchStub = vi.fn(async (url: string, init?: RequestInit) => {
    const method = String(url).split('/').pop()!;
    calls.push({ method, body: JSON.parse(String(init?.body ?? '{}')) });
    const next = queue[method]?.shift();
    if (next) return next();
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
        id += 1;
        return ok({ message_id: id, chat: { id: OWNER } });
      default:
        return ok(true);
    }
  });
  return {
    calls,
    fetchStub,
    /** Следующие ответы метода — по очереди, потом обычные. */
    then: (method: string, ...replies: Reply[]) =>
      (queue[method] = [...(queue[method] ?? []), ...replies]),
    sends: () => calls.filter((call) => call.method === 'sendMessage'),
    polls: () => calls.filter((call) => call.method === 'getUpdates'),
  };
}

const failure = (status: number, extra: Record<string, unknown> = {}) =>
  new Response(
    JSON.stringify({ ok: false, error_code: status, description: `E${status}`, ...extra }),
    {
      status,
    },
  );
const updates = () => new Response(JSON.stringify({ ok: true, result: [] }));

/** Ответ, который выдаётся, когда тест решит. */
function held() {
  let release: (response: Response) => void = () => undefined;
  const promise = new Promise<Response>((done) => (release = done));
  return { reply: () => promise, release: (response: Response) => release(response) };
}

/** Старт хука каждого вызова (`hookStartedAt`); по умолчанию — миг регистрации. */
const starts = new Map<string, number>();
/** Вызовы, за которыми следит мост агента (`OutsideRelay.bridgeWatched`): он правда прислал вопрос. */
const watching = new Set<string>();
/** Вызовы, за которыми мост следил и перестал (`OutsideRelay.bridgeLost`): он умер до ответа. */
const lost = new Set<string>();

function relayAsk(id: string, askedAt: number, startedAt = askedAt): PendingAskItem {
  starts.set(id, startedAt);
  return {
    key: `rq:${id}`,
    target: { kind: 'relayPermission', toolUseId: id },
    openId: 's1',
    source: { project: 'shop', chatTitle: 'Вход', cli: 'Claude Code', app: 'agentdeck' },
    askedAt: new Date(askedAt).toISOString(),
    immediate: true,
    toolName: 'Bash',
    description: 'Bash',
    summary: 'git push',
    chat: { chatId: 's1', sessionId: 's1', projectPath: '/w/shop', title: 'Вход' },
    solo: true,
  } as PendingAskItem;
}

describe('один отправитель вопроса хука рядом со своим мостом агента', () => {
  let svc: TelegramAnswersService | undefined;
  let now = T0;
  afterEach(() => {
    svc?.stop();
    svc = undefined;
    starts.clear();
    watching.clear();
    lost.clear();
    vi.unstubAllGlobals();
  });

  function make(
    bot: ReturnType<typeof fakeBot>,
    items: PendingAskItem[],
    extra: {
      bridgeSends?: boolean;
      reclaimed?: (id: string) => boolean;
      vanished?: (target: PendingAskItem['target']) => Vanished;
    } = {},
  ) {
    now = T0;
    vi.stubGlobal('fetch', bot.fetchStub);
    const store = new AnswersStore();
    store.setSettings({ enabled: true, afterMinutes: 0, ownerId: String(OWNER) });
    const trace: { event: RelayTraceMilestone; facts: RelayTraceFacts }[] = [];
    const logs: string[] = [];
    svc = new TelegramAnswersService({
      store,
      token: () => TOKEN,
      agentBotIds: () => new Set(),
      collect: async () => items,
      apply: vi.fn(async () => ({ ok: true as const })),
      vanished: extra.vanished ?? (() => ({ kind: 'inPanel' })),
      trace: (event, facts) => trace.push({ event, facts }),
      bridgeSends: () => extra.bridgeSends ?? true,
      hookStartedAt: (id) => starts.get(id),
      bridgeWatched: (id) => watching.has(id),
      bridgeLost: (id) => {
        // `throw` в наборе — чтение пропажи моста падает.
        if (lost.has('throw')) throw new Error('relay gone');
        return lost.has(id);
      },
      ...(extra.reclaimed ? { reclaimed: extra.reclaimed } : {}),
      log: (line) => logs.push(line),
      now: () => now,
      scanMs: 3_600_000,
      coalesceMs: 0,
    });
    return { svc, trace, logs };
  }

  /** Сбой опроса до вопроса: опрос в `error`, второй запрос (проверка) держится тестом. */
  async function failedPoll(bot: ReturnType<typeof fakeBot>, s: TelegramAnswersService) {
    const first = held();
    const probe = held();
    bot.then('getUpdates', first.reply, probe.reply);
    await s.restart();
    expect(s.covers()).toBe(true);
    now = T0 + 10_000;
    first.release(failure(502));
    await vi.waitFor(() => expect(bot.polls()).toHaveLength(2));
    expect(s.status().state).toBe('error');
    return probe;
  }

  it('после сбоя опроса сразу короткая проверка (timeout 0), а не длинный опрос', async () => {
    const bot = fakeBot();
    const { svc: s } = make(bot, []);
    const probe = await failedPoll(bot, s);
    const [long, check] = bot.polls();
    expect(long!.body.timeout).toBe(50);
    expect(check!.body.timeout).toBe(0);
    probe.release(updates());
    await vi.waitFor(() => expect(s.status().state).toBe('polling'));
    await vi.waitFor(() => expect(bot.polls()).toHaveLength(3));
    expect(bot.polls()[2]!.body.timeout).toBe(50);
  });

  it('вопрос, заданный при сбое опроса, шлёт мост: панель после восстановления молчит', async () => {
    const bot = fakeBot();
    const items: PendingAskItem[] = [];
    const { svc: s, trace } = make(bot, items);
    const probe = await failedPoll(bot, s);
    items.push(relayAsk('toolu_e1', T0 + 20_000));
    watching.add('toolu_e1');
    expect(s.covers()).toBe(false);
    now = T0 + 24_000;
    probe.release(updates());
    await vi.waitFor(() => expect(s.status().state).toBe('polling'));
    await s.scan();
    now = T0 + 40_000;
    await s.scan();
    expect(bot.sends()).toHaveLength(0);
    expect(trace.map((one) => one.event)).toEqual(['yielded']);
    expect(trace[0]!.facts).toMatchObject({ toolUseId: 'toolu_e1', by: 'bridge' });
  });

  it('опрос вернулся внутри отрезка вокруг вопроса — шлёт панель: мост мог спросить уже после', async () => {
    const bot = fakeBot();
    const items: PendingAskItem[] = [];
    const { svc: s, trace } = make(bot, items);
    const probe = await failedPoll(bot, s);
    items.push(relayAsk('toolu_w', T0 + 20_000));
    now = T0 + 21_000;
    probe.release(updates());
    await vi.waitFor(() => expect(s.status().state).toBe('polling'));
    // Опрос вернулся на 21-й секунде — внутри отрезка: мост мог спросить уже после, панель шлёт.
    await s.scan();
    expect(bot.sends()).toHaveLength(1);
    expect(trace.map((one) => one.event)).toEqual(['sent']);
  });

  it('мост спросил при покрытии, сбой начался сразу, регистрация пришла через 5 с — шлёт панель', async () => {
    const bot = fakeBot();
    const items: PendingAskItem[] = [];
    const { svc: s, trace } = make(bot, items);
    const first = held();
    const probe = held();
    bot.then('getUpdates', first.reply, probe.reply);
    await s.restart();
    // Хук стартовал на 10-й секунде: мост в этот миг услышал «покрываю» и уступил.
    now = T0 + 10_000;
    expect(s.covers()).toBe(true);
    now = T0 + 11_000;
    first.release(failure(502));
    await vi.waitFor(() => expect(bot.polls()).toHaveLength(2));
    // Вызов нашёлся в транскрипте и зарегистрирован только на 15-й.
    items.push(relayAsk('toolu_late', T0 + 15_000, T0 + 10_000));
    now = T0 + 30_000;
    probe.release(updates());
    await vi.waitFor(() => expect(s.status().state).toBe('polling'));
    await s.scan();
    expect(bot.sends()).toHaveLength(1);
    expect(trace.map((one) => [one.event, one.facts.toolUseId])).toEqual([['sent', 'toolu_late']]);
  });

  it('моста, который правда пишет, нет — вопрос при сбое опроса шлёт панель', async () => {
    const bot = fakeBot();
    const items: PendingAskItem[] = [];
    const { svc: s } = make(bot, items, { bridgeSends: false });
    const probe = await failedPoll(bot, s);
    items.push(relayAsk('toolu_nb', T0 + 20_000));
    now = T0 + 30_000;
    probe.release(updates());
    await vi.waitFor(() => expect(s.status().state).toBe('polling'));
    await s.scan();
    expect(bot.sends()).toHaveLength(1);
  });

  it('вопрос, который хук регистрировал заново после перезапуска панели, шлёт панель', async () => {
    const bot = fakeBot();
    const items: PendingAskItem[] = [];
    const { svc: s, trace } = make(bot, items, { reclaimed: (id) => id === 'toolu_re' });
    const probe = await failedPoll(bot, s);
    items.push(relayAsk('toolu_re', T0 + 20_000), relayAsk('toolu_new', T0 + 20_000));
    watching.add('toolu_re').add('toolu_new');
    now = T0 + 30_000;
    probe.release(updates());
    await vi.waitFor(() => expect(s.status().state).toBe('polling'));
    await s.scan();
    expect(bot.sends()).toHaveLength(1);
    expect(trace.map((one) => [one.event, one.facts.toolUseId])).toEqual([
      ['sent', 'toolu_re'],
      ['yielded', 'toolu_new'],
    ]);
  });

  it('5xx при отправке: опрос не покрывает, повтор через 5 с, потом 10 с; новый вопрос шлёт мост', async () => {
    const bot = fakeBot();
    const items = [relayAsk('toolu_a', T0)];
    const { svc: s, trace } = make(bot, items);
    bot.then(
      'sendMessage',
      () => failure(502),
      () => failure(503),
    );
    await s.restart();
    await s.scan();
    expect(bot.sends()).toHaveLength(1);
    expect(s.covers()).toBe(false);
    expect(s.status().detail).toContain('E502');
    now = T0 + 4_000;
    await s.scan();
    expect(bot.sends()).toHaveLength(1);
    now = T0 + 5_000;
    await s.scan();
    expect(bot.sends()).toHaveLength(2);
    // Вопрос во время сбоя: мост в этот миг видел «не покрываю» и послал сам.
    items.push(relayAsk('toolu_b', T0 + 6_000));
    watching.add('toolu_b');
    now = T0 + 14_000;
    await s.scan();
    expect(bot.sends()).toHaveLength(2);
    now = T0 + 15_000;
    await s.scan();
    expect(bot.sends()).toHaveLength(3);
    expect(s.covers()).toBe(true);
    expect(s.status().detail).toBeUndefined();
    expect(trace.map((one) => [one.event, one.facts.toolUseId])).toEqual([
      ['sent', 'toolu_a'],
      ['yielded', 'toolu_b'],
    ]);
  });

  it('отправка отказана, в окне ответили, хук погас без отпускания — повтор не шлёт поздно', async () => {
    const bot = fakeBot();
    const items = [relayAsk('toolu_s', T0)];
    // Результат вызова в транскрипте (`OutsideRelay.endedOf` по `resultOf`): CLI уже взял ответ окна.
    let answered = false;
    const { svc: s, trace } = make(bot, items, {
      vanished: () => (answered ? { kind: 'onComputer', at: T0 + 1_000 } : { kind: 'stale' }),
    });
    bot.then('sendMessage', () => failure(502));
    await s.restart();
    await s.scan();
    expect(bot.sends()).toHaveLength(1);
    expect(s.covers()).toBe(false);
    // Запись хука ещё в сводке (тишина хука — до 15 с), Telegram снова принимает.
    answered = true;
    now = T0 + 5_000;
    await s.scan();
    expect(bot.sends()).toHaveLength(1);
    expect(trace.map((one) => [one.event, one.facts.toolUseId, one.facts.by])).toEqual([
      ['closed', 'toolu_s', 'pc-unsent'],
    ]);
    // Слать нечего — покрытие возвращает проверка «печатает» на ближайшей сверке, вопрос не
    // уходит и потом.
    now = T0 + 6_000;
    await s.scan();
    expect(bot.calls.filter((call) => call.method === 'sendChatAction')).toHaveLength(1);
    expect(s.covers()).toBe(true);
    now = T0 + 60_000;
    await s.scan();
    expect(bot.sends()).toHaveLength(1);
    expect(trace).toHaveLength(1);
  });

  it('вопрос, на который не ответили, после отказа уходит повтором (сверка с транскриптом не мешает)', async () => {
    const bot = fakeBot();
    const seen: string[] = [];
    const { svc: s, trace } = make(bot, [relayAsk('toolu_n', T0)], {
      vanished: (target) => {
        seen.push(target.kind);
        return { kind: 'stale' };
      },
    });
    bot.then('sendMessage', () => failure(502));
    await s.restart();
    await s.scan();
    now = T0 + 5_000;
    await s.scan();
    expect(bot.sends()).toHaveLength(2);
    expect(seen.length).toBeGreaterThanOrEqual(2);
    expect(trace.map((one) => one.event)).toEqual(['sent']);
  });

  it('отправка отказана, а слать больше нечего — проверка «печатает» по расписанию повторов возвращает покрытие', async () => {
    const bot = fakeBot();
    const items = [relayAsk('toolu_a', T0)];
    const { svc: s } = make(bot, items);
    bot.then('sendMessage', () => failure(502));
    bot.then('sendChatAction', () => failure(502));
    await s.restart();
    await s.scan();
    expect(s.covers()).toBe(false);
    // На вопрос ответили в окне — слать нечего; без проверки опрос не покрывал бы до перезапуска.
    items.length = 0;
    const probes = () => bot.calls.filter((call) => call.method === 'sendChatAction');
    now = T0 + 4_000;
    await s.scan();
    expect(probes()).toHaveLength(0);
    now = T0 + 5_000;
    await s.scan();
    expect(probes()).toHaveLength(1);
    expect(probes()[0]!.body).toEqual({ chat_id: String(OWNER), action: 'typing' });
    expect(s.covers()).toBe(false);
    now = T0 + 14_000;
    await s.scan();
    expect(probes()).toHaveLength(1);
    now = T0 + 15_000;
    await s.scan();
    expect(probes()).toHaveLength(2);
    expect(s.covers()).toBe(true);
    expect(s.status().detail).toBeUndefined();
    // Покрытие вернулось — проверок больше нет, и сообщений проверка не шлёт.
    now = T0 + 120_000;
    await s.scan();
    expect(probes()).toHaveLength(2);
    expect(bot.sends()).toHaveLength(1);
  });

  it('просьба Telegram подождать дольше предела: пауза по retry_after, не больше минуты', async () => {
    const bot = fakeBot();
    const { svc: s } = make(bot, [relayAsk('toolu_r', T0)]);
    bot.then('sendMessage', () => failure(429, { parameters: { retry_after: 300 } }));
    await s.restart();
    await s.scan();
    expect(s.covers()).toBe(false);
    now = T0 + 59_000;
    await s.scan();
    expect(bot.sends()).toHaveLength(1);
    now = T0 + 60_000;
    await s.scan();
    expect(bot.sends()).toHaveLength(2);
    expect(s.covers()).toBe(true);
  });

  it('пока отправка ждёт retry_after, опрос не покрывает', async () => {
    const bot = fakeBot();
    const { svc: s } = make(bot, [relayAsk('toolu_q', T0)]);
    let coveredDuringRetry: boolean | undefined;
    bot.then(
      'sendMessage',
      () => failure(429, { parameters: { retry_after: 0 } }),
      () => {
        coveredDuringRetry = s.covers();
        return new Response(
          JSON.stringify({ ok: true, result: { message_id: 9, chat: { id: OWNER } } }),
        );
      },
    );
    await s.restart();
    await s.scan();
    expect(coveredDuringRetry).toBe(false);
    expect(bot.sends()).toHaveLength(2);
    expect(s.covers()).toBe(true);
  });

  it('мост уступку не подтвердил (вызов не отслеживает — пропустил его по своей причине): через 12 с после регистрации шлёт панель', async () => {
    const bot = fakeBot();
    const items: PendingAskItem[] = [];
    const { svc: s, trace } = make(bot, items);
    const probe = await failedPoll(bot, s);
    items.push(relayAsk('toolu_z1', T0 + 20_000));
    now = T0 + 24_000;
    probe.release(updates());
    await vi.waitFor(() => expect(s.status().state).toBe('polling'));
    await s.scan();
    now = T0 + 20_000 + BRIDGE_CONFIRM_MS - 1;
    await s.scan();
    expect(bot.sends()).toHaveLength(0);
    // Первая отправка отказана — повтор через 5 с; след «unconfirmed» — один раз на вопрос.
    bot.then('sendMessage', () => failure(502));
    now = T0 + 20_000 + BRIDGE_CONFIRM_MS;
    await s.scan();
    expect(bot.sends()).toHaveLength(1);
    now = T0 + 40_000;
    await s.scan();
    expect(bot.sends()).toHaveLength(2);
    now = T0 + 50_000;
    await s.scan();
    expect(bot.sends()).toHaveLength(2);
    expect(trace.map((one) => [one.event, one.facts.by])).toEqual([
      ['unconfirmed', 'panel'],
      ['sent', undefined],
    ]);
  });

  it('слежка моста пришла до срока — уступка подтверждена, панель молчит и после срока', async () => {
    const bot = fakeBot();
    const items: PendingAskItem[] = [];
    const { svc: s, trace } = make(bot, items);
    const probe = await failedPoll(bot, s);
    items.push(relayAsk('toolu_cf', T0 + 20_000));
    now = T0 + 24_000;
    probe.release(updates());
    await vi.waitFor(() => expect(s.status().state).toBe('polling'));
    await s.scan();
    expect(trace).toHaveLength(0);
    now = T0 + 31_000;
    watching.add('toolu_cf');
    await s.scan();
    now = T0 + 45_000;
    await s.scan();
    expect(bot.sends()).toHaveLength(0);
    expect(trace.map((one) => [one.event, one.facts.by])).toEqual([['yielded', 'bridge']]);
  });

  it('409, пока уступка ждёт подтверждения: без слежки моста вопрос уходит по сроку и без опроса', async () => {
    const bot = fakeBot();
    const items: PendingAskItem[] = [];
    const { svc: s, trace } = make(bot, items);
    const probe = await failedPoll(bot, s);
    items.push(relayAsk('toolu_cw', T0 + 20_000));
    now = T0 + 20_000 + BRIDGE_CONFIRM_MS - 150;
    probe.release(failure(409));
    await vi.waitFor(() => expect(s.status().state).toBe('conflict'));
    expect(bot.sends()).toHaveLength(0);
    now = T0 + 20_000 + BRIDGE_CONFIRM_MS + 100;
    await vi.waitFor(() => expect(bot.sends()).toHaveLength(1), { timeout: 3_000 });
    expect(trace.map((one) => [one.event, one.facts.toolUseId])).toEqual([
      ['unconfirmed', 'toolu_cw'],
      ['sent', 'toolu_cw'],
    ]);
  });

  it('409, а мост за уступленным вопросом следит — панель его не шлёт', async () => {
    const bot = fakeBot();
    const items: PendingAskItem[] = [];
    const { svc: s, trace } = make(bot, items);
    const probe = await failedPoll(bot, s);
    items.push(relayAsk('toolu_cb', T0 + 20_000));
    watching.add('toolu_cb');
    now = T0 + 40_000;
    probe.release(failure(409));
    await vi.waitFor(() => expect(s.status().state).toBe('conflict'));
    await new Promise((done) => setTimeout(done, 300));
    expect(bot.sends()).toHaveLength(0);
    expect(trace).toHaveLength(0);
  });

  it('мост подтвердил уступку и пропал до ответа — вопрос шлёт панель (след «bridge-lost»), один раз, с повтором при отказе', async () => {
    const bot = fakeBot();
    const items: PendingAskItem[] = [];
    const { svc: s, trace } = make(bot, items);
    const probe = await failedPoll(bot, s);
    items.push(relayAsk('toolu_bl', T0 + 20_000));
    watching.add('toolu_bl');
    now = T0 + 24_000;
    probe.release(updates());
    await vi.waitFor(() => expect(s.status().state).toBe('polling'));
    await s.scan();
    now = T0 + 40_000;
    await s.scan();
    expect(bot.sends()).toHaveLength(0);
    // Мост умер: его слежка кончилась и не вернулась.
    lost.add('toolu_bl');
    bot.then('sendMessage', () => failure(502));
    now = T0 + 50_000;
    await s.scan();
    expect(bot.sends()).toHaveLength(1);
    now = T0 + 55_000;
    await s.scan();
    expect(bot.sends()).toHaveLength(2);
    now = T0 + 70_000;
    await s.scan();
    expect(bot.sends()).toHaveLength(2);
    expect(trace.map((one) => [one.event, one.facts.by])).toEqual([
      ['yielded', 'bridge'],
      ['bridge-lost', 'panel'],
      ['sent', undefined],
    ]);
    expect(trace[1]!.facts).toMatchObject({ toolUseId: 'toolu_bl', ms: 30_000 });
  });

  it('слежка за уступленным вопросом забыта (мост молчит дольше её памяти) — мост тоже потерян: шлёт панель, «unconfirmed» нет', async () => {
    const bot = fakeBot();
    const items: PendingAskItem[] = [];
    const { svc: s, trace } = make(bot, items);
    const probe = await failedPoll(bot, s);
    items.push(relayAsk('toolu_bf', T0 + 20_000));
    watching.add('toolu_bf');
    now = T0 + 24_000;
    probe.release(updates());
    await vi.waitFor(() => expect(s.status().state).toBe('polling'));
    await s.scan();
    watching.delete('toolu_bf');
    now = T0 + 40_000;
    await s.scan();
    expect(bot.sends()).toHaveLength(1);
    expect(trace.map((one) => [one.event, one.facts.by])).toEqual([
      ['yielded', 'bridge'],
      ['bridge-lost', 'panel'],
      ['sent', undefined],
    ]);
  });

  it('пропажу моста прочесть не вышло — мост будто пропал: уступленный вопрос шлёт панель', async () => {
    const bot = fakeBot();
    const items: PendingAskItem[] = [];
    const { svc: s, trace } = make(bot, items);
    const probe = await failedPoll(bot, s);
    items.push(relayAsk('toolu_bt', T0 + 20_000));
    watching.add('toolu_bt');
    now = T0 + 24_000;
    probe.release(updates());
    await vi.waitFor(() => expect(s.status().state).toBe('polling'));
    await s.scan();
    lost.add('throw');
    now = T0 + 40_000;
    await s.scan();
    expect(bot.sends()).toHaveLength(1);
    expect(trace.map((one) => one.event)).toEqual(['yielded', 'bridge-lost', 'sent']);
  });

  it('409, мост подтвердил уступку и пропал — толчок сверки (kick) шлёт вопрос без опроса', async () => {
    const bot = fakeBot();
    const items: PendingAskItem[] = [];
    const { svc: s, trace } = make(bot, items);
    const probe = await failedPoll(bot, s);
    items.push(relayAsk('toolu_bk', T0 + 20_000));
    watching.add('toolu_bk');
    now = T0 + 40_000;
    probe.release(failure(409));
    await vi.waitFor(() => expect(s.status().state).toBe('conflict'));
    await new Promise((done) => setTimeout(done, 300));
    expect(bot.sends()).toHaveLength(0);
    // Мост жив — толчок ничего не шлёт.
    s.kick();
    await new Promise((done) => setTimeout(done, 400));
    expect(bot.sends()).toHaveLength(0);
    lost.add('toolu_bk');
    s.kick();
    await vi.waitFor(() => expect(bot.sends()).toHaveLength(1), { timeout: 3_000 });
    expect(trace.map((one) => [one.event, one.facts.toolUseId])).toEqual([
      ['bridge-lost', 'toolu_bk'],
      ['sent', 'toolu_bk'],
    ]);
  });

  it('409 между регистрацией и сверкой: уступленный панели вопрос уходит сразу, один раз', async () => {
    const bot = fakeBot();
    const items: PendingAskItem[] = [];
    const { svc: s, trace } = make(bot, items);
    const first = held();
    bot.then('getUpdates', first.reply);
    await s.restart();
    now = T0 + 10_000;
    expect(s.covers()).toBe(true);
    items.push(relayAsk('toolu_c', T0 + 10_000));
    now = T0 + 10_500;
    first.release(failure(409));
    await vi.waitFor(() => expect(s.status().state).toBe('conflict'));
    await vi.waitFor(() => expect(bot.sends()).toHaveLength(1));
    now = T0 + 20_000;
    await s.scan();
    expect(bot.sends()).toHaveLength(1);
    expect(trace.map((one) => [one.event, one.facts.toolUseId])).toEqual([['sent', 'toolu_c']]);
  });

  it('409, а на уступленный панели вопрос уже ответили в окне — он не уходит', async () => {
    const bot = fakeBot();
    const items: PendingAskItem[] = [];
    const { svc: s, trace } = make(bot, items, {
      vanished: () => ({ kind: 'onComputer', at: T0 + 10_200 }),
    });
    const first = held();
    bot.then('getUpdates', first.reply);
    await s.restart();
    now = T0 + 10_000;
    items.push(relayAsk('toolu_w', T0 + 10_000));
    now = T0 + 10_500;
    first.release(failure(409));
    await vi.waitFor(() => expect(s.status().state).toBe('conflict'));
    await vi.waitFor(() =>
      expect(trace.map((one) => [one.event, one.facts.by])).toEqual([['closed', 'pc-unsent']]),
    );
    expect(bot.sends()).toHaveLength(0);
  });

  it('409, а отправка не прошла — веха undelivered и строка журнала, не тишина', async () => {
    const bot = fakeBot();
    const items: PendingAskItem[] = [];
    const { svc: s, trace, logs } = make(bot, items);
    const first = held();
    bot.then('getUpdates', first.reply);
    bot.then('sendMessage', () => failure(502));
    await s.restart();
    now = T0 + 10_000;
    items.push(relayAsk('toolu_u', T0 + 10_000));
    now = T0 + 10_500;
    first.release(failure(409));
    await vi.waitFor(() => expect(trace.map((one) => one.event)).toContain('undelivered'));
    expect(logs.some((line) => line.includes('owed ask not delivered'))).toBe(true);
  });
});

describe('кто шлёт вопрос хука (relayOwner, CoverLog)', () => {
  const log = (...marks: [number, boolean][]) => {
    const cover = new CoverLog();
    for (const [at, on] of marks) cover.note(at, on);
    return cover;
  };
  const judge = (
    cover: CoverLog,
    askedAt: number,
    now: number,
    extra: { startedAt?: number; reclaimed?: boolean; bridgeSends?: boolean } = {
      startedAt: askedAt,
    },
  ) =>
    relayOwner({
      askedAt,
      now,
      reclaimed: false,
      bridgeSends: true,
      covered: (from, to) => cover.anyBetween(from, to),
      ...extra,
    });

  it('покрывал весь отрезок — панель; не покрывал весь отрезок — мост', () => {
    expect(judge(log([0, true]), 10_000, 11_000)).toBe('panel');
    expect(judge(log([0, true], [5_000, false]), 10_000, 13_000)).toBe('bridge');
  });

  it('покрытие хоть в миг отрезка, до или после вопроса, — панель', () => {
    expect(judge(log([0, true], [9_200, false]), 10_000, 13_000)).toBe('panel');
    expect(judge(log([0, false], [12_000, true]), 10_000, 13_000)).toBe('panel');
    expect(judge(log([0, false], [14_000, true]), 10_000, 14_000)).toBe('bridge');
  });

  it('отрезок начинается от старта хука: мост спросил тогда, регистрация пришла позже', () => {
    // Покрывал до 6-й секунды, хук стартовал на 5-й, вызов нашёлся и зарегистрирован на 12-й.
    const cover = log([0, false], [1_000, true], [6_000, false]);
    expect(judge(cover, 12_000, 16_000, { startedAt: 5_000 })).toBe('panel');
    expect(judge(cover, 12_000, 16_000, { startedAt: 11_000 })).toBe('bridge');
    // Старт неизвестен (хук прежней версии) — отрезок с запасом на поиск вызова, 10 с.
    expect(judge(cover, 14_000, 18_000, {})).toBe('panel');
    expect(judge(cover, 20_000, 24_000, {})).toBe('bridge');
  });

  it('запас до старта хука — 1 с: смена за 0,9 с — панель, за 1,1 с — решает текущее состояние', () => {
    // Оба хука CLI запускает разом; разбег их старта меньше секунды. Смена покрытия раньше
    // уже видна мосту, и он решил по ней: панель, сочтя такую смену своей, дала бы дубль.
    expect(judge(log([0, true], [9_100, false]), 10_000, 13_000)).toBe('panel');
    expect(judge(log([0, true], [8_900, false]), 10_000, 13_000)).toBe('bridge');
    expect(judge(log([0, true], [8_900, false]), 10_000, 11_000)).toBe('wait');
    expect(judge(log([0, true], [8_900, false], [12_000, true]), 10_000, 12_500)).toBe('panel');
    // Обратная смена: покрытие вернулось за 0,9 с до старта — панель; за 1,1 с — тоже панель,
    // текущее состояние «покрываю».
    expect(judge(log([0, false], [9_100, true]), 10_000, 13_000)).toBe('panel');
    expect(judge(log([0, false], [8_900, true]), 10_000, 13_000)).toBe('panel');
    expect(OWNER_LEFT_MS).toBe(1_000);
  });

  it('отрезок не кончился, покрытия не было — решать рано', () => {
    expect(judge(log([0, false]), 10_000, 12_000)).toBe('wait');
    expect(judge(log([0, false]), 10_000, 10_000 + OWNER_WINDOW_MS)).toBe('bridge');
  });

  it('журнал моложе отрезка, вопрос заново после перезапуска или моста нет — панель', () => {
    expect(judge(log([9_500, false]), 10_000, 20_000)).toBe('panel');
    // Тот же отрезок без флагов — мост: панель шлёт только из-за флага.
    expect(judge(log([0, false]), 30_000, 40_000)).toBe('bridge');
    expect(judge(log([0, false]), 30_000, 40_000, { startedAt: 30_000, reclaimed: true })).toBe(
      'panel',
    );
    expect(judge(log([0, false]), 30_000, 40_000, { startedAt: 30_000, bridgeSends: false })).toBe(
      'panel',
    );
  });

  it('подтверждение уступки: слежка моста — мост в любой миг; без неё до 12 с после регистрации — ждать, с 12 с — панель', () => {
    expect(BRIDGE_CONFIRM_MS).toBe(12_000);
    expect(confirmYield({ askedAt: 10_000, now: 10_000, watched: true })).toBe('bridge');
    expect(confirmYield({ askedAt: 10_000, now: 600_000, watched: true })).toBe('bridge');
    expect(
      confirmYield({ askedAt: 10_000, now: 10_000 + BRIDGE_CONFIRM_MS - 1, watched: false }),
    ).toBe('wait');
    expect(confirmYield({ askedAt: 10_000, now: 10_000 + BRIDGE_CONFIRM_MS, watched: false })).toBe(
      'panel',
    );
  });

  it('журнал пишет только смены и держит последние', () => {
    const cover = new CoverLog();
    cover.note(0, false);
    for (let i = 1; i <= 200; i++) cover.note(i * 1_000, i % 2 === 0);
    expect(cover.anyBetween(0, 1)).toBe(true);
    cover.note(300_000, false);
    cover.note(301_000, false);
    expect(cover.anyBetween(300_500, 302_000)).toBe(false);
  });
});

describe('просьба Telegram подождать (callHtml, onWait)', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('onWait узнаёт срок до паузы, затем повтор', async () => {
    const order: string[] = [];
    let n = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        order.push(`call${++n}`);
        return n === 1
          ? failure(429, { parameters: { retry_after: 2 } })
          : new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }));
      }),
    );
    const result = await callHtml(
      TOKEN,
      'sendMessage',
      'x',
      { chat_id: 'owc' },
      {
        onWait: (ms) => order.push(`wait${ms}`),
        sleep: async (ms) => void order.push(`sleep${ms}`),
      },
    );
    expect(result.ok).toBe(true);
    expect(order).toEqual(['call1', 'wait2000', 'sleep2000', 'call2']);
  });
});
