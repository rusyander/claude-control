import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { blockingQuestion, lastAssistantText, noteHash, stopNoteSent } from './stop-note-mirror.ts';

/**
 * Панель молчит о ходе вне себя, только если заметку о нём правда послал мост агента в
 * Telegram. Правило моста — копия; здесь оно сверяется: (1) с ожиданиями на наборе
 * текстов, где правила панели и моста расходятся (ревью 15.11: четыре текста панель
 * считала ожиданием, а мост — нет); (2) с самим мостом — копия его модулей во временной
 * папке, тот же набор, тот же ответ; запись моста о посланной заметке читается копией.
 * Моста на машине нет (CI) — сверка (2) пропускается с причиной, (1) идёт всегда.
 */

/** Тексты конца хода и ждёт ли по ним мост. */
const TEXTS: { text: string; bridge: boolean }[] = [
  // Ревью 15.11: панель считает ожиданием, мост — нет.
  { text: 'Миграция готова.\n\nЖду отмашки…', bridge: false },
  { text: 'Всё собрано.\n\nШаг за вами.', bridge: false },
  { text: 'Ветка готова.\n\nСкажите «да» — и я запушу.', bridge: false },
  { text: 'Поправил форму.\n\nЖду, пока вы проверите вход.', bridge: false },
  // Вопрос в конце и слова ожидания моста.
  { text: 'Схема готова.\n\nПрименить миграцию к базе разработки?', bridge: true },
  { text: 'Есть два пути.\nЖду вашего решения.', bridge: true },
  { text: 'Нужно ваше подтверждение перед удалением.', bridge: true },
  { text: 'Выберите вариант: A или B.', bridge: true },
  { text: 'Решать вам.', bridge: true },
  { text: 'Шаг «Сборка» — «готово?»', bridge: true },
  // Не вопрос: код, ссылки, вопрос в середине отчёта.
  {
    text: 'Готово.\n\n```js\nconst ok = a ? b : c;\nif (x?.y) go();\n```\nВсё зелёное.',
    bridge: false,
  },
  { text: 'Справка: https://example.com/help?topic=chat открыта.', bridge: false },
  { text: 'Флаг `--dry?` убран.', bridge: false },
  {
    text: 'Почему падало? Таймер.\nстрока 2\nстрока 3\nстрока 4\nстрока 5\nстрока 6\nИсправил.',
    bridge: false,
  },
  {
    text: `${'Длинный отчёт строка. '.repeat(60)}\n${'и ещё. '.repeat(40)}\nДальше?`,
    bridge: true,
  },
  { text: '', bridge: false },
];

const line = (record: unknown): string => `${JSON.stringify(record)}\n`;
const assistant = (...content: unknown[]) => line({ type: 'assistant', message: { content } });
const user = (content: unknown) => line({ type: 'user', message: { content } });

/** Хвосты транскриптов: чем кончилась последняя реплика агента. */
const TRANSCRIPTS: Record<string, string> = {
  plain: user('сделай') + assistant({ type: 'text', text: 'Готово. Пушить?' }),
  split:
    user('сделай') +
    assistant({ type: 'text', text: 'Первая часть.' }) +
    assistant({ type: 'tool_use', id: 't1', name: 'Bash', input: {} }) +
    user([{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }]) +
    assistant({ type: 'text', text: 'Итог.' }, { type: 'text', text: 'Жду вашего ответа.' }),
  toolLast:
    user('сделай') +
    assistant({ type: 'text', text: 'Сейчас?' }) +
    assistant({ type: 'tool_use', id: 't2', name: 'Bash', input: {} }),
  resultLast:
    assistant({ type: 'text', text: 'Сейчас?' }) +
    user([{ type: 'tool_result', tool_use_id: 't3', content: 'ok' }]),
  broken: '{"type":"assis' + '\n' + assistant({ type: 'text', text: 'Хвост?' }),
};

describe('правило заметки моста — копия в панели', () => {
  it.each(TEXTS.map((entry) => [entry.text.slice(0, 40), entry] as const))(
    '%s',
    (_name, { text, bridge }) => {
      expect(blockingQuestion(text) !== null).toBe(bridge);
    },
  );

  it('отрывок длиннее 900 знаков обрезается с начала, как у моста', () => {
    const question = blockingQuestion(`${'а'.repeat(1200)}\nИтак?`);
    expect(question?.length).toBe(900);
    expect(question?.startsWith('…')).toBe(true);
  });
});

describe('заметка ушла — по записи моста', () => {
  let dir: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'cc-stop-note-'));
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it('запись сессии с отпечатком этого вопроса — ушла; другой отпечаток, нет записи, битый файл — нет', () => {
    const transcript = join(dir, 's1.jsonl');
    writeFileSync(transcript, TRANSCRIPTS.plain!);
    const cache = join(dir, 'note.json');
    writeFileSync(cache, JSON.stringify({ s1: noteHash('Готово. Пушить?') }));
    expect(stopNoteSent(cache, 's1', transcript)).toBe(true);
    expect(stopNoteSent(cache, 's2', transcript)).toBe(false);
    writeFileSync(cache, JSON.stringify({ s1: noteHash('другой вопрос?') }));
    expect(stopNoteSent(cache, 's1', transcript)).toBe(false);
    writeFileSync(cache, '{битый');
    expect(stopNoteSent(cache, 's1', transcript)).toBe(false);
    expect(stopNoteSent(join(dir, 'missing.json'), 's1', transcript)).toBe(false);
  });
});

/** Модули моста на этой машине; переопределяет `AGENTDECK_BRIDGE_HOOKS`. */
const BRIDGE_HOOKS = process.env.AGENTDECK_BRIDGE_HOOKS ?? join(homedir(), '.claude', 'hooks');
const BRIDGE_FILES = [
  'telegram-stop-note.mjs',
  'reply-language.mjs',
  'telegram-relay-common.mjs',
  'transcript.mjs',
];
const bridgePresent = BRIDGE_FILES.every((file) => existsSync(join(BRIDGE_HOOKS, 'lib', file)));

interface BridgeModules {
  blockingQuestion: (text: string) => string | null;
  lastAssistantText: (transcript: string) => string;
  telegramStopNote: (
    input: Record<string, unknown>,
    env: NodeJS.ProcessEnv,
    launch: () => { on: () => void; unref: () => void },
  ) => null;
}

describe.skipIf(!bridgePresent)(
  'сверка с самим мостом (копия его модулей во временной папке)',
  () => {
    let dir: string;
    let bridge: BridgeModules;

    beforeAll(async () => {
      dir = mkdtempSync(join(tmpdir(), 'cc-bridge-copy-'));
      mkdirSync(join(dir, 'lib'));
      for (const file of BRIDGE_FILES)
        copyFileSync(join(BRIDGE_HOOKS, 'lib', file), join(dir, 'lib', file));
      const note = (await import(
        pathToFileURL(join(dir, 'lib', 'telegram-stop-note.mjs')).href
      )) as BridgeModules;
      const reply = (await import(
        pathToFileURL(join(dir, 'lib', 'reply-language.mjs')).href
      )) as BridgeModules;
      bridge = { ...note, lastAssistantText: reply.lastAssistantText };
    });
    afterAll(() => rmSync(dir, { recursive: true, force: true }));

    it('правило вопроса: тот же ответ на каждом тексте набора', () => {
      for (const { text } of TEXTS)
        expect(blockingQuestion(text), text).toBe(bridge.blockingQuestion(text));
    });

    it('последняя реплика агента: тот же текст на каждом хвосте транскрипта', () => {
      for (const [name, body] of Object.entries(TRANSCRIPTS)) {
        const file = join(dir, `${name}.jsonl`);
        writeFileSync(file, body);
        expect(lastAssistantText(file), name).toBe(bridge.lastAssistantText(file));
      }
    });

    it('мост послал заметку — копия видит её по записи; мост промолчал — копия тоже', () => {
      const config = join(dir, 'config');
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        CLAUDE_CONFIG_DIR: config,
        TG_RELAY_ANY_TRANSCRIPT: '1',
        CLAUDE_TG_RELAY: '',
      };
      delete env.AGENTDECK_TREE;
      const launched: string[] = [];
      const launch = () => {
        launched.push('note');
        return { on: () => undefined, unref: () => undefined };
      };
      const cache = join(config, 'cache', 'telegram-stop-note.json');
      TEXTS.forEach(({ text }, n) => {
        const sessionId = `sess-${n}`;
        const transcript = join(dir, `${sessionId}.jsonl`);
        writeFileSync(transcript, user('сделай') + assistant({ type: 'text', text: text || 'ок' }));
        const before = launched.length;
        bridge.telegramStopNote(
          { session_id: sessionId, transcript_path: transcript, cwd: dir },
          env,
          launch,
        );
        const sent = launched.length > before;
        expect(stopNoteSent(cache, sessionId, transcript), text).toBe(sent);
      });
      expect(launched.length).toBe(TEXTS.filter((entry) => entry.bridge).length);
      expect(readFileSync(cache, 'utf8')).toContain('sess-4');
    });
  },
);
