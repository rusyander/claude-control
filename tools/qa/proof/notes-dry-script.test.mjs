/**
 * Сухая модель заметок внутри прогона доказательства (P9 + P10): на сообщение «Заметки к правкам»
 * отвечает правками (Read, Edit, «заметки приняты»), на первое слово чата перехвата — готовностью,
 * всё прочее — как `proofDryScript` ядра. Ходы заметок и готовность берутся из `live/model.mjs`
 * (`notesReply`, `takeoverReply`) — те же, что у ноги заметок: копии логики нет, и тест это держит.
 * Модуль тянет TS ядра — strip-types, как у `proof-run.mjs`:
 *
 *   node tools/qa/proof/notes-dry-script.test.mjs
 */
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';

if (!process.execArgv.includes('--experimental-strip-types')) {
  const self = fileURLToPath(import.meta.url);
  const r = spawnSync(
    process.execPath,
    ['--experimental-strip-types', '--no-warnings', '--test', self, ...process.argv.slice(2)],
    // Под внешним `node --test` вложенный раннер с NODE_TEST_CONTEXT молча пропускает файлы — зелёный без единого теста.
    { stdio: 'inherit', env: { ...process.env, NODE_TEST_CONTEXT: undefined } },
  );
  process.exit(r.status ?? 1);
}

const { describe, it } = await import('node:test');
const assert = (await import('node:assert/strict')).default;
const { proofNotesDryScript } = await import('./notes-dry-script.mjs');
const { DRY_SCRIPT_NOTES } = await import('./stand.mjs');
const { NOTES_DONE, TAKEOVER_READY, liveLegsScript, notesReply, takeoverReply } =
  await import('./live/model.mjs');
const { SIDE_REPLY } = await import('../../../apps/core/src/stub-tasks/__fixtures__/script.ts');

const COPY = 'C:/copy/unit';
const NOTES_TEXT = [
  'Заметки к правкам (2):',
  'p10-notes-a.txt:2\n> P10 строка человека A\nЗамени эту строку целиком на `P10-NOTE-OK-A` — больше ничего не меняй.',
  'p10-notes-b.txt:2\n> P10 строка человека B\nЗамени эту строку целиком на `P10-NOTE-OK-B` — больше ничего не меняй.',
].join('\n\n');
const OPENING =
  'Человек взял единицу u1 задачи «T» вручную и работает в её копии: C:/copy/unit.\nКонвейер стоит.';

const system = `Primary working directory: ${COPY}\nplatform: win32`;
const user = (text) => ({ role: 'user', content: text });
const toolUse = (id, name, input) => ({
  role: 'assistant',
  content: [{ type: 'tool_use', id, name, input }],
});
const toolResult = (id) => ({
  role: 'user',
  content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }],
});
const ctxOf = (body) => ({ request: { body }, info: { tools: [] }, dialect: 'anthropic-messages' });
/** Беседа заметок после `n` ходов инструментов (каждый — вызов и результат). */
function notesBody(n) {
  const messages = [user(NOTES_TEXT)];
  for (let i = 0; i < n; i++) messages.push(toolUse(`t${i}`, 'X', {}), toolResult(`t${i}`));
  return { system, messages };
}

describe('proofNotesDryScript', () => {
  const script = proofNotesDryScript({ refFile: 'unused.json' });

  it('plays the notes message: Read and Edit per file, then «заметки приняты»', async () => {
    const moves = [];
    for (let i = 0; i < 5; i++) moves.push(await script(ctxOf(notesBody(i))));
    assert.deepEqual(
      moves.slice(0, 4).map((m) => [m.tool.name, m.tool.args.file_path.split('/').pop()]),
      [
        ['Read', 'p10-notes-a.txt'],
        ['Edit', 'p10-notes-a.txt'],
        ['Read', 'p10-notes-b.txt'],
        ['Edit', 'p10-notes-b.txt'],
      ],
    );
    assert.deepEqual(moves[1].tool.args, {
      file_path: `${COPY}/p10-notes-a.txt`,
      old_string: 'P10 строка человека A',
      new_string: 'P10-NOTE-OK-A',
    });
    assert.deepEqual(moves[3].tool.args.new_string, 'P10-NOTE-OK-B');
    assert.deepEqual(moves[4], { text: NOTES_DONE });
  });

  it('answers the take-over chat opening with the ready word', async () => {
    const got = await script(ctxOf({ system, messages: [user(OPENING)] }));
    assert.equal(got.text.startsWith(TAKEOVER_READY), true);
  });

  it('a step brief that mentions the take-over words is not the chat opening', async () => {
    const brief = `agentdeck-step: 01900000-0000-7000-8000-0000000000b1\n(work, step 1)\n${OPENING}`;
    const got = await script(ctxOf({ system, messages: [user(brief)] }));
    assert.deepEqual(got, { text: SIDE_REPLY });
  });

  it('anything else goes to the core dry script (side request: its side reply)', async () => {
    const got = await script(ctxOf({ system, messages: [user('сгенерируй заголовок')] }));
    assert.deepEqual(got, { text: SIDE_REPLY });
  });

  it('shares the move logic with the live legs model, not a copy of it', async () => {
    for (const n of [0, 1, 4]) {
      const body = notesBody(n);
      const expected = notesReply(body);
      assert.deepEqual(await script(ctxOf(body)), expected);
      assert.deepEqual(await liveLegsScript({})(ctxOf(body)), expected);
    }
    const opening = { system, messages: [user(OPENING)] };
    assert.deepEqual(await script(ctxOf(opening)), takeoverReply(opening));
    assert.deepEqual(await liveLegsScript({})(ctxOf(opening)), takeoverReply(opening));
    assert.equal(notesReply({ system, messages: [user('привет')] }), null);
    assert.equal(takeoverReply({ system, messages: [user('привет')] }), null);
  });
});

describe('stand wiring', () => {
  it('DRY_SCRIPT_NOTES names an existing module and an exported script factory', async () => {
    assert.equal(existsSync(DRY_SCRIPT_NOTES.module), true);
    assert.equal(DRY_SCRIPT_NOTES.export, 'proofNotesDryScript');
    const made = (await import(pathToFileURL(DRY_SCRIPT_NOTES.module).href))[
      DRY_SCRIPT_NOTES.export
    ];
    assert.equal(typeof made({ refFile: 'x.json', paceMs: 1, holdFile: 'h' }), 'function');
  });
});
