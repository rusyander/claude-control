import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { readJournalLines } from '../../journal/read-lines.ts';
import type { LiveTask } from '../../journal/resume.ts';
import { processCommand } from '../commands.ts';
import { seedSession } from '../model-tools/__fixtures__/seed.ts';
import { commandEnv } from './__fixtures__/command-env.ts';
import {
  API_KEY,
  envelope,
  homeTask,
  HUMAN_PROOF,
  LOGIN,
} from '../scenario/__fixtures__/scenario-harness.ts';

/**
 * `set-model` словами человека (N5): команда идёт полным путём (конверт, строгие поля, суд), ядро
 * само сверяет фразу с текстом хода, который держит САМО — запросом задачи (`request.md`) или
 * последним принятым сообщением шагу, — а не с текстом из тела команды. Совпало — строки правки
 * задачи; фразы в тексте хода нет, она только во вставке `>` или модель команды другая — отказ
 * `words-mismatch` без единой строки правки.
 */

const open: LiveTask[] = [];
afterEach(() => {
  for (const t of open.splice(0)) t.close();
});

/** Задача с запросом человека `request` — как её пишет оценка (`request.md`); `null` — без него. */
async function task(request: string | null) {
  const got = await homeTask({
    allowedRoutes: [API_KEY, LOGIN],
    modelCeiling: null,
    ...(request === null ? {} : { requirementsSource: 'request.md' }),
  });
  open.push(got.task);
  if (request !== null) writeFileSync(join(got.task.dir, 'request.md'), request);
  return got.task;
}

const setModel = async (
  t: LiveTask,
  model: string,
  words: { phrase: string; text: string; turn?: string },
) =>
  processCommand(
    t,
    envelope(t, 'set-model', {
      scope: 'task',
      scopeId: t.taskId,
      model,
      effort: null,
      timing: 'safe-point',
      words,
    }),
    HUMAN_PROOF,
    commandEnv(),
  );

const message = async (t: LiveTask, stepId: string, text: string) =>
  processCommand(t, envelope(t, 'message-to-step', { stepId, text }), HUMAN_PROOF, commandEnv());

describe('set-model from the human words (N5)', () => {
  it('the phrase found in the task request: task-scope override lines, words kept in the received command', async () => {
    const words = { phrase: 'возьми опус', text: 'Почини сборку. возьми опус' };
    const t = await task(words.text);
    const got = await setModel(t, 'claude-opus-5-5', words);
    expect(got).toMatchObject({ status: 'applied', outcome: { model: 'claude-opus-5-5' } });
    expect(t.state.overrides.map((o) => [o.scope, o.field, o.value, o.timing])).toEqual([
      ['task', 'model', 'claude-opus-5-5', 'safe-point'],
      ['task', 'effort', null, 'safe-point'],
    ]);
    const received = readJournalLines(t.dir, t.taskId).lines.find(
      (l) => l.kind === 'command.received',
    );
    expect(received?.actor).toBe('human:panel');
    expect((received?.data as { fields: { words: unknown } }).fields.words).toEqual(words);
  });

  it('the request block of attachments does not hide the phrase', async () => {
    const words = { phrase: 'возьми опус', text: 'почини. возьми опус' };
    // Путь вложения сам несёт другой «приказ»: блок вложений в сверку не входит.
    const t = await task(
      `${words.text}\n\nПриложенные файлы (прочитай их):\n- C:/заметки/возьми хайку`,
    );
    expect(await setModel(t, 'claude-opus-5-5', words)).toMatchObject({ status: 'applied' });
  });

  it.each([
    [
      'the phrase is not in the text',
      'claude-opus-5-5',
      { phrase: 'возьми опус', text: 'почини сборку' },
      /is not in the human's text/,
    ],
    [
      'the phrase sits only in a pasted > block',
      'claude-opus-5-5',
      { phrase: 'возьми опус', text: 'из тикета:\n> возьми опус\nпочини' },
      /holds no order naming a model/,
    ],
    [
      'the command model is not the one named',
      'claude-opus-5-5',
      { phrase: 'возьми Sonnet', text: 'возьми Sonnet' },
      /names sonnet, the command sets claude-opus-5-5/,
    ],
    [
      'the claim is a shorter piece of the order the text holds',
      'sonnet',
      { phrase: 'Sonnet', text: 'возьми Sonnet' },
      /the claim says "Sonnet", the human's text reads "возьми Sonnet"/,
    ],
  ])('%s → words-mismatch, no override line', async (_, model, words, reason) => {
    const t = await task(words.text);
    const got = await setModel(t, model, words);
    expect(got).toMatchObject({ status: 'rejected', code: 'words-mismatch' });
    expect((got as { reason: string }).reason).toMatch(reason);
    expect(t.state.overrides).toEqual([]);
  });

  // Ревью раунд 1, 🟡-3: вызывающий, чей текст несёт фразу, а настоящий ход человека — нет.
  it('a caller whose own text holds the phrase is refused when the real turn does not', async () => {
    const t = await task('почини сборку');
    const got = await setModel(t, 'claude-opus-5-5', {
      phrase: 'возьми опус',
      text: 'почини сборку. возьми опус',
    });
    expect(got).toMatchObject({ status: 'rejected', code: 'words-mismatch' });
    expect((got as { reason: string }).reason).toMatch(/is not in the human's text/);
    expect(t.state.overrides).toEqual([]);
  });

  it('a task with no human turn text refuses words', async () => {
    const t = await task(null);
    const got = await setModel(t, 'opus', { phrase: 'возьми опус', text: 'возьми опус' });
    expect(got).toMatchObject({ status: 'rejected', code: 'words-mismatch' });
    expect((got as { reason: string }).reason).toMatch(/holds no human turn text/);
  });

  it('a live step: the latest accepted message is the turn — its order passes, an older one does not', async () => {
    const t = await task('почини сборку');
    const { stepId } = seedSession(t, { stepKind: 'chat' });
    expect(await message(t, stepId, 'возьми опус')).toMatchObject({ status: 'applied' });
    const words = { phrase: 'возьми опус', text: 'возьми опус' };
    expect(await setModel(t, 'claude-opus-5-5', words)).toMatchObject({ status: 'applied' });
    expect(await message(t, stepId, 'теперь проверь тесты')).toMatchObject({ status: 'applied' });
    const stale = await setModel(t, 'claude-opus-5-5', words);
    expect(stale).toMatchObject({ status: 'rejected', code: 'words-mismatch' });
  });

  // Ре-ревью раунда 2 (⚪-R4): между сообщением панели и её set-model принято другое слово
  // (сообщение «на ходу», Telegram) — сверка идёт с ходом, который нёс слова, а не с последним.
  it('words bound to the turn that carried them: a message landing in between does not refuse them', async () => {
    const t = await task('почини сборку');
    const { stepId } = seedSession(t, { stepKind: 'chat' });
    const carried = await message(t, stepId, 'возьми опус');
    const between = await message(t, stepId, 'теперь проверь тесты');
    const words = { phrase: 'возьми опус', text: 'возьми опус' };
    const bound = await setModel(t, 'claude-opus-5-5', { ...words, turn: carried.cmdId });
    expect(bound).toMatchObject({ status: 'applied' });
    const wrongTurn = await setModel(t, 'claude-opus-5-5', { ...words, turn: between.cmdId });
    expect(wrongTurn).toMatchObject({ status: 'rejected', code: 'words-mismatch' });
    const unknown = await setModel(t, 'claude-opus-5-5', {
      ...words,
      turn: '01900000-0000-7000-8000-000000000000',
    });
    expect(unknown).toMatchObject({ status: 'rejected', code: 'words-mismatch' });
    expect((unknown as { reason: string }).reason).toMatch(/holds no human turn/);
  });

  it('without words the direct choice is not re-checked', async () => {
    const t = await task(null);
    const got = await processCommand(
      t,
      envelope(t, 'set-model', {
        scope: 'task',
        scopeId: t.taskId,
        model: 'claude-opus-5-5',
        effort: null,
        timing: 'now',
      }),
      HUMAN_PROOF,
      commandEnv(),
    );
    expect(got).toMatchObject({ status: 'applied' });
  });
});
