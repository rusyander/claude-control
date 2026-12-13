import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readChats } from '../../chat/ChatHistory/ChatHistory.ts';
import { buildInbox } from '../../chat/chat-inbox/chat-inbox.ts';
import { createTranscriptTailReader } from '../../chat/chat-inbox/transcript-tail.ts';
import { permissionOutput } from '../../chat/outside-relay/outside-relay-hook-lib.mjs';
import { applyAnswer, type Inject, type InjectRequest } from './apply.ts';
import { collectPendingAsks } from './collect.ts';
import { TelegramAnswersService } from './service.ts';
import { AnswersStore } from './store.ts';
import type { Vanished } from './telegram-answers.types.ts';

/**
 * Несколько вопросов в одном вызове `AskUserQuestion`, который держит хук панели (VS Code,
 * терминал). Живой случай 18.11: два вопроса, в Telegram виден один, ответ с телефона окно не
 * закрыл. Здесь — путь панели на настоящих частях (транскрипт → сводка → ожидания → сообщение →
 * нажатия → ответ маршруту хука → решение CLI): видны все вопросы, ответы собираются по одному,
 * хук получает их все разом; множественный выбор; ответ на компьютере посреди ответов.
 * Весь путь через настоящий хук и заглушку Bot API — `tools/qa/check-telegram-questions.mjs`.
 */

const TOKEN = '123456789:AAHfakefakefakefakefakefakefakefake';
const OWNER = 4242;
const SESSION = 'e6600235-aae9-4656-9743-7f40a74e61f5';
const TOOL_USE = 'toolu_two';
const BASE = {
  question: 'Какую базу взять?',
  header: 'База',
  multiSelect: false,
  options: [{ label: 'Postgres' }, { label: 'SQLite' }],
};
const CHECKS = {
  question: 'Какие проверки прогнать?',
  header: 'Проверки',
  multiSelect: true,
  options: [{ label: 'lint' }, { label: 'unit' }, { label: 'e2e' }],
};
const INPUT = { questions: [BASE, CHECKS] };

function transcript(at: string): string {
  const base = {
    sessionId: SESSION,
    cwd: '/w/shop',
    version: '2.1.330',
    entrypoint: 'claude-vscode',
  };
  return (
    [
      {
        ...base,
        type: 'user',
        uuid: 'u1',
        timestamp: at,
        message: { role: 'user', content: 'Собери окружение' },
      },
      {
        ...base,
        type: 'assistant',
        uuid: 'a1',
        timestamp: at,
        message: {
          role: 'assistant',
          stop_reason: 'tool_use',
          content: [{ type: 'tool_use', id: TOOL_USE, name: 'AskUserQuestion', input: INPUT }],
        },
      },
    ]
      .map((record) => JSON.stringify(record))
      .join('\n') + '\n'
  );
}

let root: string | undefined;
let service: TelegramAnswersService | undefined;
beforeEach(() => vi.stubEnv('WEB_PORT', '8888'));
afterEach(() => {
  service?.stop();
  service = undefined;
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  if (root) rmSync(root, { recursive: true, force: true });
  root = undefined;
});

type Body = Record<string, unknown>;
type Buttons = { inline_keyboard: { text: string; callback_data: string }[][] };
const buttonsOf = (body: Body) =>
  ((body.reply_markup as Buttons | undefined)?.inline_keyboard ?? []).flat();
const labelsOf = (body: Body) => buttonsOf(body).map((button) => button.text);

/** Сводка как у маршрута: вопрос из хвоста транскрипта, хук держит вызов — `relay`. */
async function start() {
  root = mkdtempSync(join(tmpdir(), 'cc-tg-relay-q-'));
  const projects = join(root, 'projects');
  mkdirSync(join(projects, '-w-shop'), { recursive: true });
  const now = Date.now();
  writeFileSync(
    join(projects, '-w-shop', `${SESSION}.jsonl`),
    transcript(new Date(now - 60_000).toISOString()),
  );
  const tail = createTranscriptTailReader(() => projects);
  // Ответили в окне: хук отпустил вызов (`release('pc')`) — сводка его больше не видит.
  const window = { answered: false };
  const collect = async () => {
    if (window.answered) return [];
    const inbox = buildInbox({
      chats: readChats(projects),
      runs: [],
      permissions: [],
      lastAsked: (chatId) => tail(chatId)?.asked,
      clientOf: (chatId) => tail(chatId)?.client,
      now,
    });
    for (const chat of inbox.chats)
      for (const ask of chat.asks) if (ask.kind === 'question') ask.relay = true;
    return collectPendingAsks({ inbox, defaultCli: 'Claude Code' });
  };

  const calls: { method: string; body: Body }[] = [];
  let nextId = 76;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit) => {
      const method = String(url).split('/').pop()!;
      const body = JSON.parse(String(init.body ?? '{}')) as Body;
      calls.push({ method, body });
      const ok = (result: unknown) =>
        new Response(JSON.stringify({ ok: true, result }), { status: 200 });
      if (method === 'getMe') return ok({ id: 123456789, username: 'deck_bot' });
      if (method === 'getWebhookInfo') return ok({ url: '' });
      if (method === 'getUpdates') {
        return new Promise<Response>((_, reject) =>
          init.signal?.addEventListener('abort', () => reject(new Error('aborted'))),
        );
      }
      if (method === 'sendMessage') return ok({ message_id: ++nextId, chat: { id: OWNER } });
      return ok(true);
    }),
  );
  const injected: InjectRequest[] = [];
  const inject: Inject = async (request) => {
    injected.push(request);
    return { statusCode: 200, body: '{"ok":true}' };
  };
  const store = new AnswersStore();
  store.setSettings({ enabled: true, afterMinutes: 0, ownerId: String(OWNER), ownerName: '' });
  service = new TelegramAnswersService({
    store,
    sendGraceMs: 0,
    coalesceMs: 0,
    token: () => TOKEN,
    agentBotIds: () => new Set(),
    collect,
    apply: (target, answer, clientId) =>
      applyAnswer(target, answer, { inject, runParams: () => undefined, clientId }),
    sendToChat: async () => ({ ok: false, detail: 'не нужен' }),
    vanished: (): Vanished => (window.answered ? { kind: 'onComputer' } : { kind: 'stale' }),
    log: () => undefined,
    scanMs: 3_600_000,
  });
  await service.restart();
  await service.scan();
  const sent = calls.filter((call) => call.method === 'sendMessage');
  expect(sent).toHaveLength(1);
  const messageId = 77;
  /** Последний вид сообщения: последняя правка или отправка. */
  const view = (): Body =>
    calls
      .filter((call) => call.method === 'editMessageText' && call.body.message_id === messageId)
      .at(-1)?.body ?? sent[0]!.body;
  let update = 10;
  const toasts = () =>
    calls.filter((call) => call.method === 'answerCallbackQuery').map((call) => call.body.text);
  /** Нажатие кнопки владельцем по её подписи в текущем виде сообщения. */
  const press = async (label: string) => {
    const button = buttonsOf(view()).find((one) => one.text === label);
    if (!button) throw new Error(`нет кнопки «${label}»: ${labelsOf(view()).join(' | ')}`);
    update += 1;
    await service!.handleUpdate({
      update_id: update,
      callback_query: {
        id: `cb${update}`,
        from: { id: OWNER },
        data: button.callback_data,
        message: { message_id: messageId, chat: { id: OWNER } },
      },
    });
  };
  return { calls, injected, view, press, toasts, window };
}

describe('два вопроса в одном вызове, который держит хук панели', () => {
  it('первое сообщение показывает оба вопроса: кнопки у первого, второй строкой «⏭ 2/2»', async () => {
    const { view } = await start();
    const text = String(view().text);
    expect(text.split('\n').slice(0, 2)).toEqual([
      '<b>❓ ВОПРОС 1/2 · 📁 shop · VS Code · Собери окружение</b>',
      '<b>Какую базу взять?</b>',
    ]);
    expect(text).toContain('⏭ 2/2 Какие проверки прогнать?');
    expect(text).toContain('Ответ уйдёт агенту после последнего вопроса.');
    expect(labelsOf(view())).toEqual(['1. Postgres', '2. SQLite', '✍️ Свой ответ']);
  });

  it('ответ на первый ничего не шлёт хуку и выводит второй с отмеченным первым ответом', async () => {
    const { view, press, injected, toasts } = await start();
    await press('2. SQLite');
    expect(injected).toEqual([]);
    expect(toasts().at(-1)).toBe('Принято — следующий вопрос');
    const text = String(view().text);
    expect(text).toContain('❓ ВОПРОС 2/2');
    expect(text).toContain('<b>Какие проверки прогнать?</b>');
    expect(text).toContain('✅ 1/2 Какую базу взять? — <b>SQLite</b>');
    expect(text).not.toContain('Ответ уйдёт агенту после последнего вопроса.');
    expect(labelsOf(view())).toEqual([
      '☐ 1. lint',
      '☐ 2. unit',
      '☐ 3. e2e',
      '✅ Готово',
      '✍️ Свой ответ',
    ]);
  });

  it('множественный выбор: «Готово» без выбора — подсказка; после выбора хук получает ответы на ОБА вопроса', async () => {
    const { view, press, injected, toasts } = await start();
    await press('1. Postgres');
    await press('✅ Готово');
    expect(toasts().at(-1)).toBe('Сначала выберите хотя бы один вариант');
    expect(injected).toEqual([]);
    await press('☐ 1. lint');
    await press('☐ 3. e2e');
    expect(labelsOf(view()).slice(0, 3)).toEqual(['☑ 1. lint', '☐ 2. unit', '☑ 3. e2e']);
    await press('✅ Готово');
    const answers = { 'Какую базу взять?': 'Postgres', 'Какие проверки прогнать?': 'lint, e2e' };
    expect(injected).toEqual([
      { method: 'POST', url: `/api/outside/asks/${TOOL_USE}/answer`, payload: { answers } },
    ]);
    // Что хук отдаст CLI из этого ответа — та же форма, что у одного вопроса.
    expect(permissionOutput({ state: 'answered', answers }, INPUT)).toEqual({
      hookSpecificOutput: {
        hookEventName: 'PermissionRequest',
        decision: { behavior: 'allow', updatedInput: { ...INPUT, answers } },
      },
    });
    expect(String(view().text)).toContain('✅ Ответ: Postgres / lint, e2e');
    expect(labelsOf(view())).toEqual([]);
  });

  it('ответ в окне на компьютере посреди ответов с телефона — «Отвечено на компьютере», хуку ничего', async () => {
    const { view, press, injected, window } = await start();
    await press('2. SQLite');
    window.answered = true;
    await service!.scan();
    expect(String(view().text)).toContain('✅ Отвечено на компьютере');
    expect(labelsOf(view())).toEqual([]);
    expect(injected).toEqual([]);
  });
});
