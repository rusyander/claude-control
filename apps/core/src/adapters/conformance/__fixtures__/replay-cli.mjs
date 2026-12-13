#!/usr/bin/env node
// Подставной CLI набора соответствия: проигрывает ЗАПИСЬ живого CLI (stream-json, очищенную от
// путей) в ответ на настоящий stdin переходника. Ставится обёрткой под именем CLI (`claude`,
// `qwen`) на PATH пина — переходник идёт тем же путём, что к живому CLI: платформа, хост
// сессии, файлы сеанса, насос. Нужен там, где живого CLI нет (Linux-контейнер, CI).
//
// Окружение:
//   REPLAY_FIXTURE — запись (.jsonl); нет — вывода нет вовсе;
//   REPLAY_DUMP    — сюда JSON: argv, окружение, cwd и все строки stdin (переписывается);
//   REPLAY_STDERR  — текст в stderr при выходе; REPLAY_EXIT — код выхода (по умолчанию 0);
//   REPLAY_EAGER=1 — первый отрезок сразу, не дожидаясь сообщения (ошибка запуска);
//   REPLAY_OUTLIVE_MS — столько живёт после конца stdin (CLI, переживший хост сессии);
//   REPLAY_MUTE_ONCE — путь метки: нет файла — этот запуск его создаёт и немеет (stdin пишется в
//                      дамп, в stdout ни байта, управляющие запросы без ответа — немой старт
//                      живого CLI); файл есть — обычный проигрыш;
//   REPLAY_HOOK_MS / REPLAY_MUTE_HOOKS — хуки SessionStart (ниже, у их разбора);
//   REPLAY_VERSION — ответ на `--version` (по умолчанию 0.0.0).
//
// Запись режется на отрезки: отрезок кончается строкой `result` и следующими за ней строками
// `command_lifecycle completed`. Отрезок со строкой `system task_notification` — фоновое
// пробуждение: выходит сам следом за предыдущим. Остальные — по одному на сообщение `user`.
// Строка `control_response` записи — ответ CLI на наш управляющий запрос: выходит, когда в
// stdin пришёл запрос с тем же id. После строки `control_request can_use_tool` проигрыш ждёт
// в stdin `control_response` с её id — как живой CLI ждёт ответа о праве.
// Голый node, без типов; пишет только REPLAY_DUMP.
import { existsSync, readFileSync, writeFileSync, writeSync } from 'node:fs';
import { createInterface } from 'node:readline';

const env = process.env;
// `--version` — как у живого CLI, одной строкой и выход (версию читает замер базы ядра, G9);
// REPLAY_VERSION — какая версия, по умолчанию 0.0.0. Проигрыш и REPLAY_DUMP не трогаются.
if (process.argv.includes('--version')) {
  writeSync(1, `${env.REPLAY_VERSION ?? '0.0.0'} (replay)\n`);
  process.exit(0);
}
// Немой запуск — ровно один: метку пишет первый, следующие играют запись.
const mute = Boolean(env.REPLAY_MUTE_ONCE) && !existsSync(env.REPLAY_MUTE_ONCE);
if (mute) writeFileSync(env.REPLAY_MUTE_ONCE, String(process.pid));
const raw = env.REPLAY_FIXTURE && !mute ? readFileSync(env.REPLAY_FIXTURE, 'utf8') : '';
const lines = raw.split('\n').filter((l) => l.trim() !== '');
const parsed = lines.map((l) => JSON.parse(l));

const answers = new Map();
const body = [];
parsed.forEach((value, i) => {
  if (value.type === 'control_response') answers.set(value.response?.request_id, lines[i]);
  else body.push({ value, text: lines[i] });
});

const segments = [];
let current = [];
for (let i = 0; i < body.length; i += 1) {
  current.push(body[i]);
  if (body[i].value.type !== 'result') continue;
  while (
    body[i + 1]?.value.type === 'command_lifecycle' &&
    body[i + 1].value.state === 'completed'
  ) {
    i += 1;
    current.push(body[i]);
  }
  segments.push(current);
  current = [];
}
if (current.length > 0) segments.push(current);
const auto = (segment) =>
  segment.some((e) => e.value.type === 'system' && e.value.subtype === 'task_notification');

const dump = { argv: process.argv.slice(2), env: { ...env }, cwd: process.cwd(), stdin: [] };
const save = () => {
  if (env.REPLAY_DUMP) writeFileSync(env.REPLAY_DUMP, JSON.stringify(dump));
};
save();

const finish = () => {
  if (env.REPLAY_STDERR) writeSync(2, env.REPLAY_STDERR);
  process.exit(Number(env.REPLAY_EXIT ?? 0));
};

const waiting = new Map();
const replies = new Set();
const answered = (id) =>
  replies.has(id) ? Promise.resolve() : new Promise((resolve) => waiting.set(id, resolve));

let next = 0;
// REPLAY_HOOK_MS — хуки SessionStart живого Claude: сразу строка `system hook_started`, затем
// столько мс ни строки записи (управляющие ответы идут, как у живого CLI), потом `hook_response`
// и обычный проигрыш. Замер 16.11: `hook_started` на 0.8 с, `queued` после конца хука.
// REPLAY_MUTE_HOOKS=1 — немой запуск тоже проходит хуки (обе строки), а потом молчит: так выглядел
// stdout сеанса, чья вводная не дошла до CLI (D4, прогон 20.11 — 7 пар хуков и ни строки больше).
const hookMs = mute && env.REPLAY_MUTE_HOOKS !== '1' ? 0 : Number(env.REPLAY_HOOK_MS ?? 0);
const hookLine = (subtype, extra = {}) =>
  `${JSON.stringify({ type: 'system', subtype, hook_id: 'replay-hook', hook_name: 'SessionStart:startup', hook_event: 'SessionStart', ...extra })}\n`;
let chain = Promise.resolve();
if (hookMs > 0) {
  writeSync(1, hookLine('hook_started'));
  chain = new Promise((resolve) => setTimeout(resolve, hookMs)).then(() => {
    writeSync(1, hookLine('hook_response', { outcome: 'success', exit_code: 0 }));
  });
}
const play = async () => {
  do {
    const segment = segments[next];
    if (!segment) break;
    next += 1;
    for (const entry of segment) {
      writeSync(1, `${entry.text}\n`);
      const v = entry.value;
      if (v.type === 'control_request' && v.request?.subtype === 'can_use_tool') {
        await answered(v.request_id);
      }
    }
  } while (segments[next] && auto(segments[next]));
  if (next >= segments.length && env.REPLAY_EXIT !== undefined) finish();
};
const enqueue = () => {
  chain = chain.then(play);
};

// Забытый тест не оставляет процесс жить часами.
setTimeout(() => process.exit(0), Number(env.REPLAY_MAX_MS ?? 120_000)).unref();

if (!mute && (env.REPLAY_EAGER === '1' || segments.length === 0)) {
  if (segments.length === 0 && env.REPLAY_EXIT !== undefined) finish();
  else enqueue();
}

createInterface({ input: process.stdin })
  .on('line', (text) => {
    let value;
    try {
      value = JSON.parse(text);
    } catch {
      value = { unparsed: text };
    }
    dump.stdin.push(value);
    save();
    if (mute) return;
    if (value.type === 'control_request') {
      const answer = answers.get(value.request_id);
      if (answer) writeSync(1, `${answer}\n`);
    } else if (value.type === 'control_response') {
      const id = value.response?.request_id;
      replies.add(id);
      waiting.get(id)?.();
    } else if (value.type === 'user') {
      enqueue();
    }
  })
  .on('close', () => {
    // Клиент ушёл (умер хост сеанса): живой CLI посреди хода доделывает его и только потом
    // выходит — REPLAY_OUTLIVE_MS держит процесс столько после конца stdin.
    const outlive = Number(env.REPLAY_OUTLIVE_MS ?? 0);
    if (outlive > 0) setTimeout(() => void chain.then(finish), outlive);
    else void chain.then(finish);
  });
