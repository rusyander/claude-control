import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DECIDED_KEEP_MS,
  DENY_PROOF_MS,
  decisionLost,
  readToolResult,
  toolResultIn,
} from './decision-proof.ts';
import { OutsideRelay } from './outside-relay.ts';

/**
 * Ревью F2, 15.11.2026: окно и Telegram ответили на право разом, CLI взял окно,
 * а сообщение Telegram называло решение телефона. Чьё решение применено, видно
 * по результату вызова в транскрипте.
 */

const REJECTED =
  "The user doesn't want to proceed with this tool use. The tool use was rejected (eg. if it was a file edit, the new_string was NOT written to the file).";
const HOOK_DENIED = 'Пользователь запретил это действие с телефона.';
// Тексты claude 2.1.322 (mapToolResultToToolResultBlockParam у AskUserQuestion):
// пары через «, », кавычки внутри не экранируются.
const ALL_OPTIONS = (pairs: string) =>
  `Your questions have been answered: ${pairs}. You can now continue with these answers in mind.`;
const OWN_TEXT = (pairs: string) =>
  `The user answered: ${pairs}. Read the answers carefully — they may request clarification, changes, or that you not proceed — and follow what they actually say.`;
const MORE = (pairs: string) =>
  `The user asked for more questions before you proceed. So far they answered: ${pairs}. Call AskUserQuestion again with follow-up questions that build on these answers (do not repeat these); do not start the task yet.`;
const MORE_NONE =
  'The user asked for more questions before answering. Call AskUserQuestion again now with further questions about this decision (do not repeat these); do not proceed with the task yet.';
const seen = (text: string) => ({ isError: false, text });

const result = (id: string, content: unknown, isError?: boolean) => ({
  type: 'user',
  message: {
    role: 'user',
    content: [
      { type: 'tool_result', tool_use_id: id, content, ...(isError ? { is_error: true } : {}) },
    ],
  },
});

describe('чьё решение о правах применил CLI', () => {
  it('отказ телефона: ошибка-отказ — применён; успешный результат — выиграло окно; нет результата 15 с — тоже окно', () => {
    expect(decisionLost('deny', { isError: true, text: HOOK_DENIED }, 200)).toBe(false);
    expect(decisionLost('deny', { isError: false, text: 'File updated' }, 200)).toBe(true);
    expect(decisionLost('deny', null, DENY_PROOF_MS - 1)).toBeUndefined();
    expect(decisionLost('deny', null, DENY_PROOF_MS)).toBe(true);
  });

  it('разрешение телефона: отказ словами CLI — выиграло окно; ошибка самой команды — применено; без результата — ждём до срока', () => {
    expect(decisionLost('allow', { isError: true, text: REJECTED }, 200)).toBe(true);
    expect(decisionLost('allow', { isError: true, text: 'Exit code 1' }, 200)).toBe(false);
    expect(decisionLost('allow', { isError: false, text: 'ok' }, 200)).toBe(false);
    expect(decisionLost('allow', null, DENY_PROOF_MS * 4)).toBeUndefined();
    expect(decisionLost('allow', null, DECIDED_KEEP_MS)).toBe(false);
  });

  it('ответ телефона на вопрос: CLI назвал вопрос с другим ответом — выиграло окно; с ответом телефона — применён; отказ в окне — окно', () => {
    const phone = { answers: { 'Где "стенд"?': 'dev, prod', 'Когда?': 'Сейчас' } };
    expect(
      decisionLost(phone, seen(ALL_OPTIONS('"Где "стенд"?"="dev, prod", "Когда?"="Сейчас"')), 200),
    ).toBe(false);
    expect(
      decisionLost(phone, seen(ALL_OPTIONS('"Где "стенд"?"="dev,prod", "Когда?"="Сейчас"')), 200),
    ).toBe(true);
    expect(
      decisionLost(phone, seen(OWN_TEXT('"Где "стенд"?"="dev, prod", "Когда?"="через час"')), 200),
    ).toBe(true);
    expect(
      decisionLost(
        phone,
        seen(OWN_TEXT('"Где "стенд"?"=(no option selected) notes: подожду, "Когда?"="Сейчас"')),
        200,
      ),
    ).toBe(true);
    expect(decisionLost(phone, seen(MORE('"Когда?"="Завтра"')), 200)).toBe(true);
    expect(decisionLost(phone, { isError: true, text: REJECTED }, 200)).toBe(true);
  });

  it('ответ на вопрос: назван хоть один вопрос телефона, а пары телефона нет хоть для одного — выиграло окно; все пары — телефон', () => {
    const phone = { answers: { 'Где "стенд"?': 'dev, prod', 'Когда?': 'Сейчас' } };
    // уточнение: на первый вопрос окно ответило как телефон, второй открыт
    expect(decisionLost(phone, seen(MORE('"Где "стенд"?"="dev, prod"')), 200)).toBe(true);
    expect(decisionLost(phone, seen(OWN_TEXT('"Где "стенд"?"="dev, prod"')), 200)).toBe(true);
    expect(
      decisionLost(phone, seen(OWN_TEXT('"Где "стенд"?"="dev, prod", "Когда?"="Сейчас"')), 200),
    ).toBe(false);
    expect(
      decisionLost(
        phone,
        seen(OWN_TEXT('"Где "стенд"?"="dev, prod" notes: срочно, "Когда?"="Сейчас"')),
        200,
      ),
    ).toBe(false);
  });

  it('ответ на вопрос: виды результата, которые даёт только окно, — выиграло окно; незнакомый вид без вопросов телефона — телефон', () => {
    const phone = { answers: { 'Какой стенд?': 'Второй' } };
    expect(decisionLost(phone, seen(MORE_NONE), 200)).toBe(true);
    expect(decisionLost(phone, seen('The user responded: давай второй'), 200)).toBe(true);
    expect(decisionLost(phone, seen('The user did not answer the questions.'), 200)).toBe(true);
    expect(
      decisionLost(
        phone,
        seen(
          'Ушёл в простой.\n\nBefore going idle the user had selected: "Какой стенд?"="Второй".',
        ),
        200,
      ),
    ).toBe(true);
    // ответ телефона со словами из этих видов в середине не путается с ними
    const wordy = { answers: { 'Что сказать?': 'The user responded: нет' } };
    expect(
      decisionLost(wordy, seen(ALL_OPTIONS('"Что сказать?"="The user responded: нет"')), 200),
    ).toBe(false);
    expect(decisionLost(phone, seen(ALL_OPTIONS('"Другой вопрос?"="Да"')), 200)).toBe(false);
    expect(decisionLost(phone, null, DENY_PROOF_MS * 4)).toBeUndefined();
    expect(decisionLost(phone, null, DECIDED_KEEP_MS)).toBe(false);
  });

  it('транскрипт не прочесть — исправлять нечем: решение телефона остаётся', () => {
    expect(decisionLost('deny', undefined, 0)).toBe(false);
    expect(decisionLost('allow', undefined, 0)).toBe(false);
  });

  it('результат ищется по id вызова; текст из строки и из блоков', () => {
    const records = [
      result('a', 'первый'),
      result('b', [{ type: 'text', text: REJECTED }], true),
    ] as never[];
    expect(toolResultIn(records, 'a')).toEqual({ isError: false, text: 'первый' });
    expect(toolResultIn(records, 'b')).toEqual({ isError: true, text: REJECTED });
    expect(toolResultIn(records, 'c')).toBeNull();
  });
});

describe('результат вызова в файлах сессии', () => {
  let dir: string | undefined;
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  it('вызов субагента — в его файле; вызов сессии — в её файле; нет сессии — undefined', () => {
    dir = mkdtempSync(join(tmpdir(), 'cc-decision-proof-'));
    const project = join(dir, 'C--w-shop');
    mkdirSync(join(project, 'sess-1', 'subagents'), { recursive: true });
    writeFileSync(join(project, 'sess-1.jsonl'), `${JSON.stringify(result('main', 'ok'))}\n`);
    writeFileSync(
      join(project, 'sess-1', 'subagents', 'agent-ag7.jsonl'),
      `${JSON.stringify(result('sub', HOOK_DENIED, true))}\n`,
    );
    expect(readToolResult(dir, { sessionId: 'sess-1', toolUseId: 'main' })).toEqual({
      isError: false,
      text: 'ok',
    });
    expect(readToolResult(dir, { sessionId: 'sess-1', toolUseId: 'sub', agentId: 'ag7' })).toEqual({
      isError: true,
      text: HOOK_DENIED,
    });
    expect(readToolResult(dir, { sessionId: 'sess-1', toolUseId: 'none' })).toBeNull();
    expect(readToolResult(dir, { sessionId: 'other', toolUseId: 'main' })).toBeUndefined();
  });
});

describe('OutsideRelay: решение телефона сверяется с транскриптом', () => {
  const setup = (
    seen: () => ReturnType<NonNullable<ConstructorParameters<typeof OutsideRelay>[0]['resultOf']>>,
  ) => {
    let now = 1_000_000;
    const traces: { event: string; by?: string }[] = [];
    const relay = new OutsideRelay({
      enabled: () => true,
      ownSession: () => false,
      now: () => now,
      trace: (event, facts) => traces.push({ event, ...(facts.by ? { by: facts.by } : {}) }),
      resultOf: () => seen(),
    });
    relay.register({ toolUseId: 'tu', sessionId: 'sess', toolName: 'Edit' });
    return { relay, traces, tick: (ms: number) => (now += ms) };
  };

  it('отказ с телефона, а вызов прошёл (окно разрешило) — запрос кончился «на компьютере»', () => {
    const { relay, traces } = setup(() => ({ isError: false, text: 'File updated' }));
    expect(relay.decide('tu', { state: 'decided', behavior: 'deny' })).toBe(true);
    expect(relay.endedOf('tu')).toEqual({ by: 'pc', at: 1_000_000 });
    expect(traces.at(-1)).toEqual({ event: 'released', by: 'pc-won' });
  });

  it('отказ применён — запрос не «на компьютере», запись сверки ушла', () => {
    let calls = 0;
    const { relay } = setup(() => {
      calls += 1;
      return { isError: true, text: HOOK_DENIED };
    });
    relay.decide('tu', { state: 'decided', behavior: 'deny' });
    expect(relay.endedOf('tu')).toBeUndefined();
    expect(relay.endedOf('tu')).toBeUndefined();
    expect(calls).toBe(1);
  });

  it('результата нет — ждём; 15 с без результата после отказа — решало окно', () => {
    const { relay, tick } = setup(() => null);
    relay.decide('tu', { state: 'decided', behavior: 'deny' });
    expect(relay.endedOf('tu')).toBeUndefined();
    tick(DENY_PROOF_MS);
    expect(relay.endedOf('tu')).toMatchObject({ by: 'pc' });
  });

  // Повторная проверка R-2: гонка на вопросе — та же, что на праве.
  it('ответ на вопрос сверяется: CLI перечислил ответ окна — запрос «на компьютере»; ответ телефона — нет', () => {
    const relayWith = (text: string) => {
      const relay = new OutsideRelay({
        enabled: () => true,
        ownSession: () => false,
        resultOf: () => ({ isError: false, text }),
      });
      relay.register({ toolUseId: 'q', sessionId: 's', toolName: 'AskUserQuestion' });
      relay.decide('q', { state: 'answered', answers: { 'Какой?': 'Первый' } });
      return relay;
    };
    expect(relayWith(ALL_OPTIONS('"Какой?"="Второй"')).endedOf('q')).toMatchObject({ by: 'pc' });
    expect(relayWith(OWN_TEXT('"Какой?"="свой ответ"')).endedOf('q')).toMatchObject({ by: 'pc' });
    expect(relayWith(ALL_OPTIONS('"Какой?"="Первый"')).endedOf('q')).toBeUndefined();
  });
});
