/**
 * Суд живых ног P10 краснеет там, где обязан: журнал заметок с двумя отправками или двумя
 * доставками, без замены в файле; прогон записанного с новой задачей, новым сеансом или запросом
 * к модели; расхождение без задачи прохода или с двумя. Каждая мутация — от зелёного образца.
 * Запуск: `node --test tools/qa/proof/live/judge.test.mjs`.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  judgeDiffNotes,
  judgeLimit,
  judgeMismatch,
  judgePick,
  judgeReplayZero,
  passed,
} from './judge.mjs';

const EDITS = [
  { path: 'a.txt', mark: 'P10-NOTE-OK-A', replace: 'P10-NOTE-OK-A' },
  { path: 'b.txt', mark: 'P10-NOTE-OK-B', replace: 'P10-NOTE-OK-B' },
];
const TEXT =
  'Заметки к правкам (2):\n\na.txt:2\n> x\n`P10-NOTE-OK-A`\n\nb.txt:2\n> y\n`P10-NOTE-OK-B`';
const received = (cmdId, text) => ({
  kind: 'command.received',
  cmdId,
  data: { kind: 'message-to-step', fields: { stepId: 's', text } },
});
const delivered = (id, seq) => ({
  kind: 'message.delivered',
  seq,
  data: { ref: { kind: 'message', id } },
});
const FILES = { 'a.txt': 'x\nP10-NOTE-OK-A\n', 'b.txt': 'y\nP10-NOTE-OK-B\n' };
const greenNotes = () => ({
  journals: { chat: [received('c1', TEXT), delivered('c1', 10)] },
  edits: EDITS,
  files: { ...FILES },
  sends: [TEXT],
});

test('заметки: образец зелёный', () => {
  assert.equal(passed(judgeDiffNotes(greenNotes())), true);
});

test('заметки: вторая отправка с меткой — красно (порча double-send)', () => {
  const input = greenNotes();
  input.journals.chat.push(received('c2', 'Повторяю: P10-NOTE-OK-A'), delivered('c2', 12));
  input.sends.push('Повторяю: P10-NOTE-OK-A');
  assert.equal(passed(judgeDiffNotes(input)), false);
});

test('заметки: две доставки одного сообщения — красно', () => {
  const input = greenNotes();
  input.journals.chat.push(delivered('c1', 11));
  assert.equal(passed(judgeDiffNotes(input)), false);
});

test('заметки: доставки нет — красно', () => {
  const input = greenNotes();
  input.journals.chat = [received('c1', TEXT)];
  assert.equal(passed(judgeDiffNotes(input)), false);
});

test('заметки: заметки ушли двумя сообщениями по одной — красно', () => {
  const input = greenNotes();
  input.journals.chat = [
    received('c1', 'a.txt:2\n`P10-NOTE-OK-A`'),
    delivered('c1', 10),
    received('c2', 'b.txt:2\n`P10-NOTE-OK-B`'),
    delivered('c2', 11),
  ];
  assert.equal(passed(judgeDiffNotes(input)), false);
});

test('заметки: агент не заменил строку — красно', () => {
  const input = greenNotes();
  input.files['b.txt'] = 'y\nP10 строка человека B\n';
  assert.equal(passed(judgeDiffNotes(input)), false);
});

const SNAP = { tasks: ['t1', 't2'], sessions: 4, modelCalls: 9 };
const OUTCOME = { ok: true, text: 'Все записанные сценарии прошли (1), модель не вызывалась.' };

test('повтор: образец зелёный', () => {
  assert.equal(
    passed(judgeReplayZero({ before: SNAP, after: { ...SNAP }, outcome: OUTCOME })),
    true,
  );
});

test('повтор: запрос к модели во время прогона — красно (порча model-call)', () => {
  const after = { ...SNAP, modelCalls: 10 };
  assert.equal(passed(judgeReplayZero({ before: SNAP, after, outcome: OUTCOME })), false);
});

test('повтор: новый сеанс модели — красно', () => {
  const after = { ...SNAP, sessions: 5 };
  assert.equal(passed(judgeReplayZero({ before: SNAP, after, outcome: OUTCOME })), false);
});

test('повтор: новая задача ядра — красно', () => {
  const after = { ...SNAP, tasks: [...SNAP.tasks, 't3'] };
  assert.equal(passed(judgeReplayZero({ before: SNAP, after, outcome: OUTCOME })), false);
});

test('повтор: настоящий режим (счёт заглушек null) — суд по журналам', () => {
  const real = { ...SNAP, modelCalls: null };
  assert.equal(
    passed(judgeReplayZero({ before: real, after: { ...real }, outcome: OUTCOME })),
    true,
  );
  assert.equal(
    passed(judgeReplayZero({ before: real, after: { ...real, sessions: 5 }, outcome: OUTCOME })),
    false,
  );
});

test('повтор: экран не сказал «модель не вызывалась» — красно', () => {
  const outcome = { ok: false, text: 'Прогон встал' };
  assert.equal(passed(judgeReplayZero({ before: SNAP, after: { ...SNAP }, outcome })), false);
});

const CARD = { count: 1, step: 'Шаг 2: проверка', text: 'x', links: 1, href: '/core?id=t3' };

test('расхождение: одна задача прохода — зелёно; ни одной или две — красно', () => {
  const after = { ...SNAP, tasks: [...SNAP.tasks, 't3'] };
  assert.equal(passed(judgeMismatch({ before: SNAP, after, card: CARD })), true);
  assert.equal(passed(judgeMismatch({ before: SNAP, after: SNAP, card: CARD })), false);
  const two = { ...SNAP, tasks: [...SNAP.tasks, 't3', 't4'] };
  assert.equal(passed(judgeMismatch({ before: SNAP, after: two, card: CARD })), false);
  assert.equal(passed(judgeMismatch({ before: SNAP, after, card: { ...CARD, links: 2 } })), false);
  assert.equal(passed(judgeMismatch({ before: SNAP, after, card: { ...CARD, step: '' } })), false);
});

test('лимит: без window-wait в журнале или без карточки — красно', () => {
  const journal = [{ kind: 'task.transition', data: { event: 'window-wait' } }];
  const view = { windowWait: { verdict: 'refused', resetAt: 1 } };
  const one = { count: 1, text: 'Лимит' };
  assert.equal(passed(judgeLimit({ journal, view, launchCard: one, boardCard: one })), true);
  assert.equal(passed(judgeLimit({ journal: [], view, launchCard: one, boardCard: one })), false);
  assert.equal(
    passed(judgeLimit({ journal, view, launchCard: { count: 0 }, boardCard: one })),
    false,
  );
});

test('выбор: правка вне packages/web, без нового текста, без блока или с двумя — красно', () => {
  const word = {
    taskId: 't',
    via: 'request.md',
    text: 'Поменяй на «Ledgerly PICK-OK»\n\nЭлемент со страницы сайта\n- текст: Ledgerly',
  };
  const base = {
    messages: [word],
    diffFiles: ['packages/web/src/i18n/en.ts'],
    frameText: 'Ledgerly PICK-OK',
    target: 'Ledgerly PICK-OK',
    chip: '<h1> Ledgerly',
  };
  assert.equal(passed(judgePick(base)), true);
  assert.equal(passed(judgePick({ ...base, diffFiles: ['README.md'] })), false);
  assert.equal(passed(judgePick({ ...base, frameText: 'Ledgerly' })), false);
  assert.equal(passed(judgePick({ ...base, messages: [{ ...word, text: 'Поменяй' }] })), false);
  assert.equal(passed(judgePick({ ...base, messages: [word, { ...word, via: 'c2' }] })), false);
});
