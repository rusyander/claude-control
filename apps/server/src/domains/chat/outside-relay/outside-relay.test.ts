import { describe, it, expect, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRelayTrace, relayTraceFileOf } from '../../notify/telegram-answers/relay-trace.ts';
import {
  BRIDGE_LOST_MS,
  DELIVERED_KEEP_MS,
  ENDED_KEEP,
  HOOK_SILENT_MS,
  OutsideRelay,
  RELAY_MAX_MS,
  WATCH_KEEP,
  WATCH_KEEP_MS,
} from './outside-relay.ts';

/**
 * Запрос сессии вне панели живёт между хуком (ждёт) и телефоном (решает), а
 * сообщение — между телефоном и хуком следующего шага. Ошибка здесь — либо
 * запрос, навсегда застрявший на телефоне, либо решение, ушедшее не тому
 * вызову, либо сообщение, отданное агенту дважды.
 */

const relay = (over: { enabled?: boolean; own?: string[]; now?: () => number } = {}) =>
  new OutsideRelay({
    enabled: () => over.enabled ?? true,
    ownSession: (id) => (over.own ?? []).includes(id),
    ...(over.now ? { now: over.now } : {}),
  });

const ask = { toolUseId: 't1', sessionId: 's1', cwd: 'C:/work/shop', toolName: 'AskUserQuestion' };
const bash = { toolUseId: 'b1', sessionId: 's1', toolName: 'Bash', input: { command: 'ls' } };
const answered = (answers: { [question: string]: string }) =>
  ({ state: 'answered', answers }) as const;

describe('OutsideRelay: вопросы и права', () => {
  it('вызов, который хук регистрирует заново (again), панель считает возвращённым', () => {
    const r = relay();
    r.register(ask);
    r.register({ ...bash, again: true });
    expect(r.reclaimed('t1')).toBe(false);
    expect(r.reclaimed('b1')).toBe(true);
    expect(r.reclaimed('nope')).toBe(false);
  });

  it('старт хука вызова: присланный, не позже регистрации; не прислан — неизвестен', () => {
    let now = 50_000;
    const r = relay({ now: () => now });
    r.register({ ...bash, startedAt: 41_000 });
    r.register({ ...ask, startedAt: 90_000 });
    r.register({ ...ask, toolUseId: 't2' });
    expect(r.hookStartedAt('b1')).toBe(41_000);
    expect(r.hookStartedAt('t1')).toBe(50_000);
    expect(r.hookStartedAt('t2')).toBeUndefined();
    expect(r.hookStartedAt('nope')).toBeUndefined();
    now += 1;
  });

  it('слежка без пометки хука панели — мост агента следит за вызовом (и до регистрации); своя слежка хука не в счёт', async () => {
    let now = 50_000;
    const traced: { event: string; facts: object }[] = [];
    const r = new OutsideRelay({
      enabled: () => true,
      ownSession: () => false,
      now: () => now,
      trace: (event, facts) => traced.push({ event, facts }),
    });
    // Мост нашёл вызов в транскрипте раньше, чем хук панели его зарегистрировал.
    r.noteWatch('t1', false);
    expect(r.bridgeWatched('t1')).toBe(true);
    r.register(bash);
    now += 2_000;
    r.noteWatch('b1', true);
    expect(r.bridgeWatched('b1')).toBe(false);
    r.noteWatch('b1', false);
    r.noteWatch('b1', false);
    expect(r.bridgeWatched('b1')).toBe(true);
    expect(r.bridgeWatched('nope')).toBe(false);
    expect(traced.filter((one) => one.event === 'watched')).toEqual([
      { event: 'watched', facts: { toolUseId: 't1', by: 'bridge-early' } },
      { event: 'watched', facts: { toolUseId: 'b1', by: 'bridge', ms: 2_000 } },
    ]);
    // Память слежки ограничена: давняя уходит, свежая (мост следит срезами) держится.
    now += WATCH_KEEP_MS + 1;
    expect(r.bridgeWatched('b1')).toBe(false);
    r.noteWatch('t9', false);
    expect(r.bridgeWatched('t1')).toBe(false);
    expect(r.bridgeWatched('t9')).toBe(true);
    // И по числу: свежих больше предела — самая давняя вытеснена.
    for (let i = 0; i < WATCH_KEEP; i++) r.noteWatch(`x${i}`, false);
    expect(r.bridgeWatched('t9')).toBe(false);
    expect(r.bridgeWatched('x0')).toBe(true);
  });

  it('мост потерян: его ожидание кончилось, а нового нет BRIDGE_LOST_MS; открытое ожидание и короткий разрыв — мост жив', () => {
    let now = 50_000;
    const r = relay({ now: () => now });
    r.register(bash);
    // Не следил вовсе — не «потерян»: потерять можно только того, кто следил.
    expect(r.bridgeLost('b1')).toBe(false);
    const first = r.noteWatch('b1', false);
    now += BRIDGE_LOST_MS + 5_000;
    // Ожидание открыто сколько угодно долго — мост его держит, он жив.
    expect(r.bridgeLost('b1')).toBe(false);
    first();
    now += BRIDGE_LOST_MS - 1;
    expect(r.bridgeLost('b1')).toBe(false);
    // Срез за срезом: новое ожидание до срока — счёт с его конца.
    const second = r.noteWatch('b1', false);
    second();
    now += BRIDGE_LOST_MS - 1;
    expect(r.bridgeLost('b1')).toBe(false);
    now += 1;
    expect(r.bridgeLost('b1')).toBe(true);
    // Своё ожидание хука панели моста не оживляет.
    const own = r.noteWatch('b1', true);
    own();
    expect(r.bridgeLost('b1')).toBe(true);
    // Два ожидания разом (мост перешёл на новый срез, прежний ещё не кончился): конец одного — не конец слежки.
    now += 1_000;
    const a = r.noteWatch('b1', false);
    const b = r.noteWatch('b1', false);
    // Конец того же ожидания дважды (повтор `finally`) считается один раз.
    a();
    a();
    now += BRIDGE_LOST_MS;
    expect(r.bridgeLost('b1')).toBe(false);
    b();
    b();
    now += BRIDGE_LOST_MS;
    expect(r.bridgeLost('b1')).toBe(true);
  });

  it('мост пережидает сбои /wait — три повтора через 1 с не делают его потерянным', () => {
    // Мост после сбоя запроса ждёт 1 с и повторяет, после трёх сбоев подряд сдаётся
    // (`telegram-relay-deck.mjs`, watch). Разрыв живого моста — до ~3 с; сдавшийся пропал по-настоящему.
    let now = 50_000;
    const r = relay({ now: () => now });
    r.register(bash);
    r.noteWatch('b1', false)();
    for (let retry = 0; retry < 3; retry += 1) {
      now += 1_000;
      expect(r.bridgeLost('b1')).toBe(false);
    }
    const back = r.noteWatch('b1', false);
    back();
    now += 3_000;
    expect(r.bridgeLost('b1')).toBe(false);
  });

  it('вопрос решён — след «watch-summary»: сколько раз мост ждал вызов и самый долгий разрыв; без слежки строки нет', async () => {
    let now = 50_000;
    const traced: { event: string; facts: object }[] = [];
    const r = new OutsideRelay({
      enabled: () => true,
      ownSession: () => false,
      now: () => now,
      trace: (event, facts) => traced.push({ event, facts }),
    });
    r.register(bash);
    r.register(ask);
    for (const gap of [5, 40, 12]) {
      const end = r.noteWatch('b1', false);
      now += 3_000;
      end();
      now += gap;
    }
    r.noteWatch('b1', false);
    r.release('b1');
    r.release('t1');
    expect(traced.filter((one) => one.event === 'watch-summary')).toEqual([
      { event: 'watch-summary', facts: { toolUseId: 'b1', by: 'bridge', ms: 40, count: 4 } },
    ]);
  });

  it('мост пропал у ждущего вызова — толчок onBridgeLost через BRIDGE_LOST_MS, один; вернулся до срока или вопрос решён — толчка нет', () => {
    vi.useFakeTimers();
    try {
      const lostOnes: string[] = [];
      const r = new OutsideRelay({
        enabled: () => true,
        ownSession: () => false,
        onBridgeLost: (id) => lostOnes.push(id),
      });
      r.register(bash);
      r.register(ask);
      r.noteWatch('b1', false)();
      vi.advanceTimersByTime(BRIDGE_LOST_MS);
      expect(lostOnes).toEqual([]);
      vi.advanceTimersByTime(100);
      expect(lostOnes).toEqual(['b1']);
      vi.advanceTimersByTime(BRIDGE_LOST_MS * 3);
      expect(lostOnes).toEqual(['b1']);
      // Мост вернулся до срока — срок с конца нового ожидания, а пока оно открыто, толчка нет.
      r.noteWatch('t1', false)();
      vi.advanceTimersByTime(BRIDGE_LOST_MS - 1_000);
      const open = r.noteWatch('t1', false);
      vi.advanceTimersByTime(BRIDGE_LOST_MS * 2);
      expect(lostOnes).toEqual(['b1']);
      // Вопрос решён — пропажа моста уже ничего не значит.
      // Свежий вызов t2: t1 к этому часу уже снят тишиной хука (HOOK_SILENT_MS), и проверка была бы пустой.
      open();
      r.register({ ...ask, toolUseId: 't2' });
      const t2 = r.noteWatch('t2', false);
      expect(r.decide('t2', answered({ 'Какой?': 'Синий' }))).toBe(true);
      t2();
      vi.advanceTimersByTime(BRIDGE_LOST_MS * 2);
      // Мост «потерян», но вопрос уже не ждёт — толчка нет.
      expect(r.bridgeLost('t2')).toBe(true);
      expect(lostOnes).toEqual(['b1']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('след пишет count вехи watch-summary — числом, без содержимого', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cc-relay-count-'));
    try {
      const trace = createRelayTrace(() => dir);
      trace('watch-summary', { toolUseId: 'toolu_abcdef123', by: 'bridge', ms: 41.6, count: 7 });
      const line = JSON.parse(readFileSync(relayTraceFileOf(dir), 'utf8').trim());
      expect(line).toMatchObject({ event: 'watch-summary', by: 'bridge', ms: 42, count: 7 });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('выключенная пересылка и свой прогон панели запрос не берут', () => {
    expect(relay({ enabled: false }).register(ask)).toBe(false);
    expect(relay({ own: ['s1'] }).register(ask)).toBe(false);
  });

  it('ответ с телефона приходит ждущему хуку и отдаётся один раз', async () => {
    const r = relay();
    expect(r.register(ask)).toBe(true);
    expect(r.isPending('t1')).toBe(true);
    const waiting = r.wait('t1', 5_000);
    expect(r.decide('t1', answered({ 'Какой?': 'Синий' }))).toBe(true);
    await expect(waiting).resolves.toEqual(answered({ 'Какой?': 'Синий' }));
    expect(r.isPending('t1')).toBe(false);
    await expect(r.wait('t1')).resolves.toEqual({ state: 'unknown' });
  });

  it('права решаются «разрешить / запретить», вопрос — только вариантами', async () => {
    const r = relay();
    r.register(bash);
    r.register(ask);
    // Решение не того рода — отказ: хук прав не умеет отдать варианты ответа.
    expect(r.decide('b1', answered({ q: 'a' }))).toBe(false);
    expect(r.decide('t1', { state: 'decided', behavior: 'allow' })).toBe(false);
    expect(r.decide('b1', { state: 'decided', behavior: 'deny' })).toBe(true);
    await expect(r.wait('b1')).resolves.toEqual({ state: 'decided', behavior: 'deny' });
  });

  it('ждущие запросы видны сводке со своим инструментом и вводом', () => {
    let now = 5_000;
    const r = relay({ now: () => now });
    r.register(bash);
    now += 10;
    r.register(ask);
    expect(r.pending()).toEqual([
      { ...bash, askedAt: 5_000 },
      { ...ask, askedAt: 5_010 },
    ]);
    r.release('b1');
    expect(r.pending().map((item) => item.toolUseId)).toEqual(['t1']);
  });

  it('решение, данное между запросами ожидания, не теряется', async () => {
    const r = relay();
    r.register(ask);
    r.decide('t1', answered({ q: 'a' }));
    await expect(r.wait('t1')).resolves.toMatchObject({ state: 'answered' });
  });

  it('ожидание без решения кончается «pending», запрос остаётся', async () => {
    const r = relay();
    r.register(ask);
    await expect(r.wait('t1', 10)).resolves.toEqual({ state: 'pending' });
    expect(r.isPending('t1')).toBe(true);
  });

  it('отпущенный запрос (ответили в окне) телефону больше не отвечается', async () => {
    const r = relay();
    r.register(ask);
    expect(r.release('t1')).toBe(true);
    expect(r.decide('t1', answered({ q: 'a' }))).toBe(false);
    await expect(r.wait('t1')).resolves.toEqual({ state: 'released' });
  });

  it('отпускание толкает сверку ответов с причиной и пишет веху с сессией; сбой толчка запрос не ломает', async () => {
    const kicks: [string, string][] = [];
    const trace: { event: string; sessionId?: string; by?: string }[] = [];
    const r = new OutsideRelay({
      enabled: () => true,
      ownSession: () => false,
      onReleased: (toolUseId, by) => {
        kicks.push([toolUseId, by]);
        throw new Error('толчок упал');
      },
      trace: (event, facts) => trace.push({ event, ...facts }),
    });
    r.register(ask);
    r.register(bash);
    expect(r.release('t1', 'pc')).toBe(true);
    expect(r.release('b1')).toBe(true);
    expect(kicks).toEqual([
      ['t1', 'pc'],
      ['b1', 'elsewhere'],
    ]);
    expect(trace.filter((e) => e.event === 'released')).toEqual([
      { event: 'released', toolUseId: 't1', by: 'pc', sessionId: 's1' },
      { event: 'released', toolUseId: 'b1', by: 'elsewhere', sessionId: 's1' },
    ]);
    await expect(r.wait('t1')).resolves.toEqual({ state: 'released' });
    expect(r.endedOf('t1')?.by).toBe('pc');
  });

  /**
   * Обычный случай: хук панели ждёт (`wait`), а вопрос отпускает мост агента — его
   * ожидание забирает запись тут же. Сессия в вехе всё равно есть: по ней след
   * одного вопроса читается от регистрации до отпускания (живой прогон 16.11 —
   * веха без сессии).
   */
  /**
   * Мост агента ответил из Telegram раньше, чем хук панели успел зарегистрировать
   * вопрос (живой прогон 16.11: ответ через 152 мс, регистрация через 260 мс), и его
   * `release` пришёл к панели первым. Поздняя регистрация уже решённого вызова не
   * перехватывается: иначе во «Входящих» и на телефоне висел бы отвеченный запрос,
   * пока хук не умрёт и запись не выметется.
   */
  it('отпущенный до регистрации вызов не перехватывается: во «Входящих» его нет', () => {
    const r = new OutsideRelay({ enabled: () => true, ownSession: () => false });
    expect(r.release('b1')).toBe(false);
    expect(r.register(bash)).toBe(false);
    expect(r.pending()).toEqual([]);
    expect(r.isPending('b1')).toBe(false);
    // Другой вызов той же сессии перехватывается как обычно.
    expect(r.register({ ...bash, toolUseId: 'b2' })).toBe(true);
  });

  it('отпускание при ждущем хуке: веха released несёт сессию', async () => {
    const trace: { event: string; sessionId?: string; by?: string }[] = [];
    const r = new OutsideRelay({
      enabled: () => true,
      ownSession: () => false,
      trace: (event, facts) => trace.push({ event, ...facts }),
    });
    r.register(bash);
    const waiting = r.wait('b1');
    expect(r.release('b1')).toBe(true);
    await expect(waiting).resolves.toEqual({ state: 'released' });
    expect(trace.filter((e) => e.event === 'released')).toEqual([
      { event: 'released', toolUseId: 'b1', by: 'elsewhere', sessionId: 's1' },
    ]);
  });

  it('решение для неизвестного вызова — отказ, чужой запрос не задет', () => {
    const r = relay();
    r.register(ask);
    expect(r.decide('t2', answered({ q: 'a' }))).toBe(false);
    expect(r.isPending('t1')).toBe(true);
  });

  it('хук замолчал (CLI вышел и убил его) — запрос уходит с телефона', async () => {
    let now = 1_000_000;
    const r = relay({ now: () => now });
    r.register(ask);
    await r.wait('t1', 5);
    now += HOOK_SILENT_MS - 1;
    expect(r.isPending('t1')).toBe(true);
    now += 2;
    expect(r.isPending('t1')).toBe(false);
    expect(r.decide('t1', answered({ q: 'a' }))).toBe(false);
  });

  it('пока хук ждёт ответа, молчанием это не считается', () => {
    let now = 1_000_000;
    const r = relay({ now: () => now });
    r.register(ask);
    void r.wait('t1', 60_000);
    now += HOOK_SILENT_MS * 3;
    expect(r.isPending('t1')).toBe(true);
    r.release('t1');
  });

  it('запрос старше предела забывается', () => {
    let now = 1_000_000;
    const r = relay({ now: () => now });
    r.register(ask);
    now += RELAY_MAX_MS + 1;
    expect(r.isPending('t1')).toBe(false);
    expect(r.decide('t1', answered({ q: 'a' }))).toBe(false);
  });
});

describe('OutsideRelay: сообщения посреди хода', () => {
  it('хук шага забирает сообщение один раз, телефон видит «доставлено»', () => {
    let now = 1_000;
    const r = relay({ now: () => now });
    r.queue('s1', 'проверь ещё мобильную вёрстку');
    expect(r.listMessages('s1')).toMatchObject({
      hooked: false,
      messages: [{ text: 'проверь ещё мобильную вёрстку', queuedAt: 1_000 }],
    });
    now = 2_000;
    expect(r.takeMessages('s1')).toEqual(['проверь ещё мобильную вёрстку']);
    // Второй шаг того же хода — уже нечего отдавать: агент не прочтёт его дважды.
    expect(r.takeMessages('s1')).toEqual([]);
    expect(r.listMessages('s1')).toMatchObject({
      hooked: true,
      messages: [{ deliveredAt: 2_000 }],
    });
  });

  it('сообщения разных сессий не смешиваются', () => {
    const r = relay();
    r.queue('s1', 'первой');
    r.queue('s2', 'второй');
    expect(r.takeMessages('s2')).toEqual(['второй']);
    expect(r.takeMessages('s1')).toEqual(['первой']);
  });

  it('хук отозвался — сессия помечена, даже если сообщений не было', () => {
    const r = relay();
    expect(r.listMessages('s9').hooked).toBe(false);
    r.takeMessages('s9');
    expect(r.listMessages('s9').hooked).toBe(true);
  });

  it('доставленное держится полчаса и уходит из ленты', () => {
    let now = 0;
    const r = relay({ now: () => now });
    r.queue('s1', 'текст');
    r.takeMessages('s1');
    now += DELIVERED_KEEP_MS + 1;
    expect(r.listMessages('s1').messages).toEqual([]);
  });
});

describe('OutsideRelay: чем кончился запрос', () => {
  it('ответ в окне (`pc`) записан с моментом; без причины — «в другом месте»', () => {
    let now = 1_000;
    const r = relay({ now: () => now });
    r.register(bash);
    r.register({ ...bash, toolUseId: 'b2' });
    now = 2_000;
    expect(r.release('b1', 'pc')).toBe(true);
    expect(r.release('b2')).toBe(true);
    expect(r.endedOf('b1')).toEqual({ by: 'pc', at: 2_000 });
    expect(r.endedOf('b2')).toEqual({ by: 'elsewhere', at: 2_000 });
    expect(r.endedOf('never')).toBeUndefined();
  });

  it('хук погас, не отпустив вопрос, а результат вызова уже в транскрипте — запрос кончился на компьютере', async () => {
    let now = 1_000;
    let result: { isError: boolean; text: string } | null = null;
    const asked: string[] = [];
    const trace: { event: string; toolUseId: string; sessionId?: string; by?: string }[] = [];
    const r = new OutsideRelay({
      enabled: () => true,
      ownSession: () => false,
      now: () => now,
      resultOf: (one) => {
        asked.push(`${one.sessionId}/${one.toolUseId}`);
        return result;
      },
      trace: (event, facts) => trace.push({ event, ...facts }),
    });
    r.register(bash);
    // Результата пока нет — вопрос ждёт, причины нет.
    expect(r.endedOf('b1')).toBeUndefined();
    expect(r.isPending('b1')).toBe(true);
    now = 2_000;
    result = { isError: false, text: 'ok' };
    expect(r.endedOf('b1')).toEqual({ by: 'pc', at: 2_000 });
    expect(r.isPending('b1')).toBe(false);
    expect(r.pending()).toEqual([]);
    expect(r.decide('b1', { state: 'decided', behavior: 'allow' })).toBe(false);
    expect(trace.filter((e) => e.event === 'released')).toEqual([
      { event: 'released', toolUseId: 'b1', by: 'pc-result', sessionId: 's1' },
    ]);
    expect(asked).toEqual(['s1/b1', 's1/b1']);
    // Причина помнится: повторный вопрос транскрипт не читает.
    expect(r.endedOf('b1')).toEqual({ by: 'pc', at: 2_000 });
    expect(asked).toHaveLength(2);
    // Вернувшийся хук узнаёт, что запрос отпущен, и выходит без решения.
    await expect(r.wait('b1')).resolves.toEqual({ state: 'released' });
  });

  it('решённый телефоном запрос сверка «результат в транскрипте» не трогает', () => {
    // Результат есть, и это решение телефона: CLI взял его, а не окно.
    const r = new OutsideRelay({
      enabled: () => true,
      ownSession: () => false,
      resultOf: () => ({ isError: false, text: 'ok' }),
    });
    r.register(bash);
    expect(r.decide('b1', { state: 'decided', behavior: 'allow' })).toBe(true);
    expect(r.endedOf('b1')).toBeUndefined();
  });

  it('память причин ограничена: старые вытесняются первыми', () => {
    const r = relay();
    for (let i = 0; i <= ENDED_KEEP; i += 1) r.release(`x${i}`, 'pc');
    expect(r.endedOf('x0')).toBeUndefined();
    expect(r.endedOf('x1')).toEqual(expect.objectContaining({ by: 'pc' }));
    expect(r.endedOf(`x${ENDED_KEEP}`)).toEqual(expect.objectContaining({ by: 'pc' }));
  });

  it('свой ответ владельца доходит до хука вместе с текстом', async () => {
    const r = relay();
    r.register(bash);
    expect(r.decide('b1', { state: 'decided', behavior: 'deny', message: 'не сейчас' })).toBe(true);
    await expect(r.wait('b1')).resolves.toEqual({
      state: 'decided',
      behavior: 'deny',
      message: 'не сейчас',
    });
  });
});
