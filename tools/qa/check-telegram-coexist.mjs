/**
 * Панель рядом со своим мостом агента в Telegram — сквозная проверка на одноразовом
 * стенде. Мост — слой конфигурации Claude Code, который сам пишет владельцу:
 * хук `PermissionRequest` (`hooks/telegram-ask-relay.mjs`) зеркалит вопросы и права
 * в Telegram и гонится с окном, Stop-заметка (`hooks/lib/telegram-stop-note.mjs`)
 * пишет «агент ждёт ответа». Панель этот слой не правит: он берётся КАК ЕСТЬ, копией
 * во временный дом (`TG_GLOBAL_LAYER`, по умолчанию `~/.claude`), и оба хука стоят в
 * одном конфиге стенда. Настоящий `claude` (модель — `packages/stub-model`), один
 * сервер-заглушка Bot API на три бота; настоящий бот и токен не трогаются никогда.
 *
 * Строки (каждая показана красной на сломанной панели — `--mutants` прогона-обвязки):
 *   X1  ответы панели выключены: шлёт один мост; нажатие в Telegram решает право
 *   X1r то же нажатие: мост отпускает вопрос в панели (`release`), след панели — «отпущен elsewhere»
 *   X1q то же для вопроса AskUserQuestion: ответ из Telegram дошёл до CLI
 *   R2  опрос бота ответов только что поднят (две минуты тишины идут): вопрос в Telegram за 15 с
 *   X2  бот ответов панели слушает: ровно один отправитель — панель; нажатие решает
 *   X2q то же для вопроса
 *   X4  ответ в окне закрывает сообщение панели «✅ Отвечено на компьютере»
 *   R3  панель жёстко перезапустилась посреди вопроса: кнопка прежнего сообщения решает вызов
 *   X3  тот же бот (бот ответов = бот агента): GET enabled false, мост шлёт сам — вопрос не потерян
 *   E1  опрос бота ответов в сбое (502) весь отрезок вокруг вопроса: шлёт один мост; опрос
 *       вернулся, пока вопрос ждёт, — панель молчит (след «yielded» после слежки моста
 *       «watched»); живой мост 20 с ждёт вызов заново (≥3 раза, след «watch-summary») — панель
 *       не берёт вопрос на себя («bridge-lost» нет); нажатие у моста решает
 *   Z1  то же, но мост в этой сессии выключен (`CLAUDE_TG_RELAY=0` в её окружении): за вызовом
 *       он не следит, уступка не подтверждена — вопрос шлёт панель (след «unconfirmed»), одно
 *       сообщение; нажатие решает
 *   Z2  как E1, но мост, подтвердив уступку, убит до ответа: слежка кончилась и не вернулась —
 *       вопрос шлёт панель (след «bridge-lost»), одно её сообщение; нажатие у панели решает; замок
 *       кэша Telegram, оставленный убитым мостом, ряд ждёт до устаревания (60 с), не удаляя
 *   S1  первая отправка панели отказана (502): повтор через ~5 с, сообщение панели приходит
 *       за 15 с, мост молчит; нажатие решает
 *   S2  Telegram отказывает панели в отправке: следующий вопрос шлёт один мост, панель не
 *       пробует и после того, как Telegram снова принимает (след «yielded»); нажатие решает;
 *       слать нечего — обещание доставки возвращает проверка «печатает…» (sendChatAction)
 *   S3  отправка отказана, хук панели погашен без отпускания, в окне ответили, Telegram снова
 *       принимает: вопрос закрыт по транскрипту как отвеченный на компьютере, поздней отправки нет
 *   C1  отправка отказана, затем 409 на опросе: уступленный панели вопрос уходит сразу, один
 *       раз, без опроса; ответ в окне решает вызов
 *   X6  мост в настройках: конец хода с вопросом — одна заметка моста, карточки панели нет
 *   X6c мост в настройках, а бота и чата у него нет: одна карточка панели, заметки нет
 *   X6w мост в настройках, но «Жду отмашки» — не его правило: одна карточка панели
 *   X6n моста нет: конец хода с вопросом — одна карточка панели
 *
 * Секреты моста лежат там, где он и панель их ищут по умолчанию, — `.mcp-secrets.env` в
 * конфиге стенда. Сбои Telegram — `fault()` заглушки, только для бота ответов.
 *
 * Тишина после старта опроса — настоящая (переменной `AGENTDECK_TELEGRAM_SEND_GRACE_MS`
 * нет): R2, X2, X2q, X4, R3, E1, Z1, Z2, S1, S2, S3 и C1 спрашивают внутри неё.
 *
 * Запуск: `node tools/qa/check-telegram-coexist.mjs` (нужен `claude` в PATH, ~5 мин).
 * `COEXIST_ONLY=X1,X6` — только названные строки. Выход: 0 — все строки держат,
 * 1 — строка упала, 2 — отказ: слоя моста нет, `claude` нет, стенд не поднялся или
 * путь состояния попал в настоящий конфиг.
 */
import { spawn, spawnSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { startStand } from './throwaway-stand.mjs';
import { startBotStub } from './telegram-bot-stub.mjs';
import { startStubModel } from '../../packages/stub-model/src/index.mjs';

const REAL = homedir();
const LAYER = resolve(process.env.TG_GLOBAL_LAYER || join(REAL, '.claude'));
// Ровно то, что мост читает при работе: хук, отправитель заметки, их библиотека и ядро
// инбокса (его хук ищет по соседству — `../../mcp-servers/telegram-inbox`).
const LAYER_PARTS = [
  'hooks/telegram-ask-relay.mjs',
  'hooks/telegram-note-send.mjs',
  'hooks/lib',
  'mcp-servers/telegram-inbox/inbox-core.mjs',
];

const OWNER = 515151;
// Токены только заглушки.
const AGENT = '7100001:COEXIST_agent_bot_stub_token_AAAAAAAA';
const ANSWERS = '7100002:COEXIST_answers_bot_stub_token_BBBBBB';
const NOTIFY = '7100003:COEXIST_notify_bot_stub_token_CCCCCCC';
const DECIDE_MS = 6_000;
/** Хук панели видит ответ окна за срез ожидания (≤3 с), отпускание будит обход ответов. */
const PANEL_PC_MS = 6_000;
/** Мост нумерует варианты (`askKeyboard` ядра инбокса). */
const RELAY_ALLOW = '1. Разрешить';
/** Конец хода вне панели панель судит через ~20 с после Stop; ждём дольше. */
const PANEL_SETTLE_WAIT_MS = 30_000;
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

const missing = LAYER_PARTS.filter((part) => !existsSync(join(LAYER, part)));
if (missing.length) {
  console.error(`отказ: слой моста ${LAYER} неполон, нет: ${missing.join(', ')}`);
  process.exit(2);
}
if (spawnSync('claude', ['--version'], { shell: true, encoding: 'utf8' }).status !== 0) {
  console.error('отказ: `claude` не найден в PATH');
  process.exit(2);
}

// ---- страж: ни один путь состояния прогона не лежит в настоящем конфиге ----------
const FORBIDDEN = [join(REAL, '.claude'), join(REAL, '.agentdeck'), join(REAL, '.claude.json')].map(
  (p) => resolve(p).toLowerCase(),
);
function guard(paths) {
  const bad = paths.filter((p) => {
    const at = resolve(p).toLowerCase();
    return FORBIDDEN.some((root) => at === root || at.startsWith(root + sep));
  });
  if (bad.length)
    console.error(`отказ: пути состояния в настоящем конфиге:\n  ${bad.join('\n  ')}`);
  return bad.length === 0;
}

const TMP = realpathSync.native(mkdtempSync(join(tmpdir(), 'tg-coexist-')));
const WORK = join(TMP, 'coexist-app');
mkdirSync(WORK, { recursive: true });
// Копия слоя во временном доме: хуки и заметка бегут оттуда, оригинал только читается.
const COPY = join(TMP, 'layer-home', '.claude');
for (const part of LAYER_PARTS) cpSync(join(LAYER, part), join(COPY, part), { recursive: true });
const RELAY = join(COPY, 'hooks', 'telegram-ask-relay.mjs').replace(/\\/g, '/');
const files = {
  TELEGRAM_CACHE_FILE: join(TMP, 'tg-cache.json'),
  TELEGRAM_ASKS_FILE: join(TMP, 'tg-asks.json'),
};
if (!guard([TMP, COPY, ...Object.values(files), `${files.TELEGRAM_CACHE_FILE}.lock`])) {
  process.exit(2);
}
const { telegramStopNote } = await import(
  pathToFileURL(join(COPY, 'hooks', 'lib', 'telegram-stop-note.mjs')).href
);

const tg = await startBotStub({
  botId: 7100001,
  username: 'coexist_bot',
  tokens: [AGENT, ANSWERS, NOTIFY],
  owner: OWNER,
});
const { bot } = tg;

let stand;
try {
  stand = await startStand({
    web: false,
    label: 'tg-coexist',
    env: { AGENTDECK_TELEGRAM_API: tg.url },
  });
} catch (err) {
  console.error(`стенд не поднялся: ${err?.message ?? err}`);
  await tg.close();
  rmSync(TMP, { recursive: true, force: true });
  process.exit(2);
}
const TOKEN_FILE = join(stand.home, '.agentdeck', 'api-token');
// Секреты моста — в его месте по умолчанию (`<CLAUDE_CONFIG_DIR>/.mcp-secrets.env`): там же
// их ищет панель, решая, может ли мост писать (`bridgeCanSend`).
const SECRETS = join(stand.cfg, '.mcp-secrets.env');
const SECRETS_AWAY = join(TMP, 'secrets-away.env');
if (!guard([stand.root, stand.cfg, TOKEN_FILE, SECRETS])) {
  await stand.stop();
  await tg.close();
  process.exit(2);
}
writeFileSync(SECRETS, `TELEGRAM_BOT_TOKEN=${AGENT}\nTELEGRAM_CHAT_ID=${OWNER}\n`);

// Окружение каждого процесса хуков сессии: стенд — панель, заглушка — Telegram.
const BASE_ENV = Object.fromEntries(
  Object.entries(process.env).filter(
    ([k]) =>
      !/^(TELEGRAM_|TG_|AGENTDECK_|ANTHROPIC_)/.test(k) &&
      !['CLAUDE_TG_RELAY', 'CLAUDE_CONFIG_DIR'].includes(k),
  ),
);
const RELAY_ENV = {
  ...BASE_ENV,
  ...files,
  CLAUDE_CONFIG_DIR: stand.cfg,
  TELEGRAM_API_BASE: tg.url,
  AGENTDECK_URL: stand.apiUrl,
  AGENTDECK_TOKEN_FILE: TOKEN_FILE,
};

// ---- строки и таблица -------------------------------------------------------------
const rows = [];
function check(row, name, ok, detail = '') {
  rows.push({ row, name, ok: Boolean(ok), detail: ok ? '' : String(detail).slice(0, 900) });
  console.log(
    `  ${ok ? 'ok  ' : 'FAIL'}  ${row} ${name}${ok || !detail ? '' : `\n        ${detail}`}`,
  );
  return ok;
}

// ---- факты Telegram ----------------------------------------------------------------
const textOf = (call) => String(call.body?.text ?? '');
const sendsOf = (marker, token) =>
  bot.calls.filter(
    (c) =>
      c.method === 'sendMessage' && textOf(c).includes(marker) && (!token || c.token === token),
  );
/** Дошедшие сообщения: отказанные заглушкой (`fault`) не в счёт. */
const deliveredOf = (marker, token) => sendsOf(marker, token).filter((c) => !c.faulted);
const buttonsOf = (call) => (call?.body?.reply_markup?.inline_keyboard ?? []).flat();
const buttonOf = (call, label) => buttonsOf(call).find((b) => b.text.includes(label));
const editsOf = (messageId, token, mark) =>
  bot.calls.filter(
    (c) =>
      c.method === 'editMessageText' &&
      c.token === token &&
      c.body?.message_id === messageId &&
      (!mark || textOf(c).includes(mark)),
  );
const press = (button, call, token) => {
  if (!button) return undefined;
  const at = Date.now();
  tg.press(button.callback_data, call.messageId, { token });
  return at;
};
async function until(probe, ms = 20_000, step = 150) {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await probe();
    if (value || Date.now() > deadline) return value;
    await sleep(step);
  }
}
/**
 * Замок кэша Telegram (каталог `<кэш>.lock`) свободен для следующего захвата: его нет, или он старше
 * правила устаревания мостового inbox-core (60 с) — тогда первый же захват его снимает. Процесс, убитый
 * внутри захвата, замок не отпускает; другие пользователи ящика ждут, пока он устареет.
 */
const LOCK_STALE_MS = 60_000;
async function lockFree(lockDir, ms = LOCK_STALE_MS + 15_000) {
  const from = Date.now();
  const state = () => {
    try {
      const age = Date.now() - statSync(lockDir).mtimeMs;
      return age > LOCK_STALE_MS + 250 ? { how: 'stale', age } : undefined;
    } catch {
      return { how: 'absent' };
    }
  };
  const seenHeld = state() === undefined;
  const free = await until(state, ms, 250);
  return { ...(free ?? { how: 'held' }), seenHeld, waited: Date.now() - from };
}
const count = (marker) =>
  `агент ${sendsOf(marker, AGENT).length}, ответы ${sendsOf(marker, ANSWERS).length}, уведомления ${sendsOf(marker, NOTIFY).length}`;

// ---- один ход настоящего `claude` --------------------------------------------------
const say = (text) => ({ text });
const toolUse = (id, name, input) => ({ tool: { name, args: input, id } });
const resultsOf = (body, id) =>
  (body?.messages ?? [])
    .flatMap((m) => (Array.isArray(m.content) ? m.content : []))
    .filter((b) => b.type === 'tool_result' && b.tool_use_id === id);
const bodyText = (block) =>
  typeof block?.content === 'string' ? block.content : JSON.stringify(block?.content ?? '');

/**
 * Один ход `claude` в потоковом режиме VS Code (stream-json + права через stdio — это
 * «окно на компьютере»). `respond` ведёт модель; `window(request)` отвечает в окне
 * (undefined — у компьютера никого; второй аргумент — pid процесса CLI); `act(session, cliPid)` — как только известна сессия;
 * `after()` — после хода, пока сессия открыта (хуки ещё смотрят транскрипт).
 */
async function runTurn({ respond, window = () => undefined, act = async () => undefined, after }) {
  const requests = [];
  const model = await startStubModel({
    route: ({ path }) => (path.includes('/messages') ? undefined : { body: {} }),
    script: async ({ request }) => {
      if (!request.tools.includes('Bash')) return say('ок');
      requests.push({ body: request.body, at: Date.now() });
      return respond(request.body, requests.length);
    },
  });
  let stdout = '';
  let sessionId;
  let resultAt;
  let resolveSession;
  const session = new Promise((done) => (resolveSession = done));
  let resolveResult;
  const finished = new Promise((done) => (resolveResult = done));
  const cli = spawn(
    'claude',
    [
      '-p',
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '--verbose',
      '--permission-prompt-tool',
      'stdio',
      '--permission-mode',
      'default',
    ],
    {
      cwd: WORK,
      shell: true,
      env: {
        ...RELAY_ENV,
        ANTHROPIC_BASE_URL: model.baseUrl,
        ANTHROPIC_API_KEY: 'stub',
        ANTHROPIC_AUTH_TOKEN: 'stub',
        ANTHROPIC_MODEL: 'stub',
        DISABLE_TELEMETRY: '1',
        DISABLE_AUTOUPDATER: '1',
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      },
    },
  );
  cli.stdin.write(
    JSON.stringify({ type: 'user', message: { role: 'user', content: 'почисти сборку' } }) + '\n',
  );
  let seen = 0;
  cli.stdout.on('data', (chunk) => {
    stdout += chunk;
    const lines = stdout.split('\n');
    for (const line of lines.slice(seen, -1)) {
      let record;
      try {
        record = JSON.parse(line);
      } catch {
        continue;
      }
      if (!sessionId && record.session_id) {
        sessionId = record.session_id;
        resolveSession(sessionId);
      }
      if (record.type === 'control_request' && record.request?.subtype === 'can_use_tool') {
        void Promise.resolve(window(record.request, cli.pid)).then((response) => {
          if (!response) return;
          cli.stdin.write(
            JSON.stringify({
              type: 'control_response',
              response: { subtype: 'success', request_id: record.request_id, response },
            }) + '\n',
          );
        });
      }
      if (record.type === 'result' && !resultAt) {
        resultAt = Date.now();
        resolveResult(true);
      }
    }
    seen = lines.length - 1;
  });
  // Мост ждёт ответа GET /api/outside/relay 800 мс; дольше — шлёт сам. Замер того же запроса
  // весь ход объясняет дубль без гадания: панель отвечала медленно или мост решал иначе.
  const latency = { max: 0, over800: 0, samples: 0 };
  let sampling = true;
  const sampler = (async () => {
    while (sampling) {
      const from = Date.now();
      await relayState().catch(() => undefined);
      const ms = Date.now() - from;
      latency.samples += 1;
      latency.max = Math.max(latency.max, ms);
      if (ms > 800) latency.over800 += 1;
      await sleep(250);
    }
  })();
  const actResult = await act(await session, cli.pid);
  const done = await Promise.race([finished, sleep(90_000).then(() => false)]);
  const alive = done && after ? await after(sessionId) : undefined;
  cli.stdin.end();
  // Ход не кончился — гасим всё дерево: `claude` запущен через оболочку, и `kill()` снял бы
  // только её, а CLI с хуком, ждущим решения, держал бы строку до предела хука.
  if (!done) {
    if (process.platform === 'win32') {
      spawnSync('taskkill', ['/PID', String(cli.pid), '/T', '/F'], { stdio: 'ignore' });
    } else cli.kill();
  }
  await Promise.race([
    new Promise((r) => (cli.exitCode !== null ? r() : cli.on('close', r))),
    sleep(15_000),
  ]);
  model.close();
  sampling = false;
  await sampler;
  return { done, sessionId, requests, resultAt, actResult, alive, latency };
}

/**
 * Процессы хука `PermissionRequest` хода — потомки процесса CLI: панели (по умолчанию) или
 * моста (`script` = `telegram-ask-relay`). Список процессов Windows собирается секунды,
 * поэтому его берут заранее, а убивают по pid (`killPids`).
 */
function panelHookPids(rootPid, script = 'outside-relay-hook') {
  const list =
    process.platform === 'win32'
      ? JSON.parse(
          spawnSync(
            'powershell',
            [
              '-NoProfile',
              '-Command',
              'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,CommandLine | ConvertTo-Json -Compress',
            ],
            { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
          ).stdout || '[]',
        ).map((p) => ({ pid: p.ProcessId, ppid: p.ParentProcessId, cmd: p.CommandLine ?? '' }))
      : spawnSync('ps', ['-eo', 'pid=,ppid=,args='], { encoding: 'utf8' })
          .stdout.split('\n')
          .map((line) => line.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/))
          .filter(Boolean)
          .map((m) => ({ pid: Number(m[1]), ppid: Number(m[2]), cmd: m[3] }));
  const below = new Set([rootPid]);
  for (let grew = true; grew;) {
    grew = false;
    for (const p of list) {
      if (!below.has(p.pid) && below.has(p.ppid)) {
        below.add(p.pid);
        grew = true;
      }
    }
  }
  return list.filter((p) => below.has(p.pid) && p.cmd.includes(script)).map((p) => p.pid);
}

/**
 * Убить хук, не дав ему отпустить вопрос: так кончается хук, которого CLI или закрытый
 * терминал гасят посреди ожидания. Возвращает число убитых процессов.
 */
function killPids(pids) {
  let killed = 0;
  for (const pid of pids) {
    try {
      if (process.platform === 'win32') {
        const res = spawnSync('taskkill', ['/PID', String(pid), '/F'], { stdio: 'ignore' });
        if (res.status === 0) killed += 1;
      } else {
        process.kill(pid, 'SIGKILL');
        killed += 1;
      }
    } catch {
      // Уже вышел.
    }
  }
  return killed;
}

/** Вызов, который CLI без спроса не пускает: Write. Метка в имени файла — её видно в сообщении. */
const inputOf = (marker) => ({ file_path: join(WORK, `${marker}.txt`), content: 'ok\n' });
const writeTurn = (id, marker) => (body) =>
  resultsOf(body, id).length ? say('готово') : toolUse(id, 'Write', inputOf(marker));
const questionOf = (marker) => {
  const question = `Когда выкатывать ${marker}?`;
  const input = {
    questions: [
      {
        question,
        header: 'Релиз',
        multiSelect: false,
        options: [
          { label: 'Сейчас', description: 'сразу' },
          { label: 'Завтра', description: 'утром' },
        ],
      },
    ],
  };
  return { question, input };
};
const askTurn = (id, input) => (body) =>
  resultsOf(body, id).length ? say('готово') : toolUse(id, 'AskUserQuestion', input);
/** Решение дошло до модели: первый запрос с результатом вызова. */
const decidedOf = (turn, id) => turn.requests.find((r) => resultsOf(r.body, id).length);
/** Когда CLI записал результат вызова в транскрипт — с этого мига ответ окна виден хукам. */
function resultWrittenAt(sessionId, id) {
  const path = findTranscript(join(stand.cfg, 'projects'), sessionId);
  try {
    const record = readFileSync(path, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line))
      .find(
        (r) =>
          r.type === 'user' &&
          (r.message?.content ?? []).some?.(
            (b) => b?.type === 'tool_result' && b.tool_use_id === id,
          ),
      );
    return record?.timestamp ? Date.parse(record.timestamp) : undefined;
  } catch {
    return undefined;
  }
}

// ---- управление панелью --------------------------------------------------------------
/**
 * Запись в стенд. 503 `decision_peer_unknown` — страж «только человек» не успел узнать
 * процесс, приславший запрос, и просит повторить через несколько секунд: повторяем.
 */
async function api(path, method, body) {
  for (let attempt = 0; ; attempt++) {
    const res = await stand.api(path, method ? { method, body } : undefined);
    if (res.status !== 503 || res.body?.code !== 'decision_peer_unknown' || attempt >= 4)
      return res;
    await sleep(2_000);
  }
}
const relayState = async () => (await api('/outside/relay')).body ?? {};
async function answersOn(token) {
  await api('/integrations/telegram/answers', 'PUT', {
    enabled: true,
    afterMinutes: 3,
    ownerId: String(OWNER),
    token,
  });
}
async function answersOff() {
  await api('/integrations/telegram/answers', 'PUT', {
    enabled: false,
    afterMinutes: 3,
    ownerId: String(OWNER),
  });
}
const answersState = async () => (await api('/integrations/telegram/answers')).body?.status?.state;
const settingsFile = join(stand.cfg, 'settings.json');
/** Хук моста в `PermissionRequest` конфига стенда: поставить или снять. */
function bridgeHook(on) {
  const settings = JSON.parse(readFileSync(settingsFile, 'utf8'));
  const permission = (settings.hooks?.PermissionRequest ?? []).filter(
    (entry) => !(entry.hooks ?? []).some((h) => h.command.includes('telegram-ask-relay')),
  );
  if (on) {
    permission.push({
      matcher: '*',
      hooks: [{ type: 'command', command: `node "${RELAY}"`, timeout: 3600 }],
    });
  }
  settings.hooks = { ...settings.hooks, PermissionRequest: permission };
  writeFileSync(settingsFile, JSON.stringify(settings, null, 2));
}
/** Stop-заметка моста — прямым вызовом с явным окружением; её отправитель — настоящий процесс. */
const stopNote = (turn) => {
  const path = findTranscript(join(stand.cfg, 'projects'), turn.sessionId);
  telegramStopNote(
    {
      hook_event_name: 'Stop',
      session_id: turn.sessionId,
      transcript_path: path,
      cwd: WORK,
      stop_hook_active: false,
    },
    RELAY_ENV,
  );
  return path;
};

const stamp = Date.now().toString(36);
const ONLY = (process.env.COEXIST_ONLY ?? '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);
const row = (name) => ONLY.length === 0 || ONLY.includes(name);

/** Нажатие в Telegram решает право: одно сообщение `token`, нажатие → решение «разрешить». */
async function permissionRow(name, token, allow) {
  const marker = `coexist_${name.toLowerCase()}_${stamp}`;
  const id = `toolu_c${name.toLowerCase()}_${stamp}`;
  let pressAt;
  const turn = await runTurn({
    respond: writeTurn(id, marker),
    act: async () => {
      const sent = await until(
        () => sendsOf(marker, token).find((c) => buttonOf(c, allow)),
        30_000,
      );
      if (sent) pressAt = press(buttonOf(sent, allow), sent, token);
      return sent;
    },
  });
  await sleep(1_000);
  const decided = decidedOf(turn, id);
  const result = decided && resultsOf(decided.body, id)[0];
  check(
    name,
    `ровно одно сообщение, и оно от ${token === ANSWERS ? 'панели' : 'моста'} (${count(marker)})`,
    sendsOf(marker).length === 1 && sendsOf(marker, token).length === 1,
    JSON.stringify({
      latency: turn.latency,
      sends: sendsOf(marker).map((c) => ({ token: c.token.split(':')[0], at: c.at })),
      trace: traceLines().filter((l) => l.toolUseId8 === short8(id)),
    }),
  );
  check(
    name,
    `нажатие в Telegram решило право за ${decided && pressAt ? decided.at - pressAt : '—'} мс (<${DECIDE_MS}), разрешено`,
    turn.done &&
      decided &&
      pressAt &&
      decided.at - pressAt < DECIDE_MS &&
      result?.is_error !== true,
    JSON.stringify({
      done: turn.done,
      pressed: Boolean(pressAt),
      result: bodyText(result).slice(0, 200),
    }),
  );
  return { turn, pressAt, id };
}

/**
 * Строки следов `logs/telegram-relay.jsonl` под корнем стенда: панели (каталог данных)
 * и моста (его конфиг) — у них одно имя файла.
 */
function traceLines() {
  const found = [];
  const walk = (dir, depth) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const path = join(dir, entry.name);
      if (entry.isDirectory() && depth > 0) walk(path, depth - 1);
      else if (entry.name === 'telegram-relay.jsonl') found.push(path);
    }
  };
  walk(stand.root, 6);
  return found.flatMap((file) =>
    readFileSync(file, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        try {
          return JSON.parse(line);
        } catch {
          return {};
        }
      }),
  );
}
const short8 = (value) =>
  String(value ?? '')
    .replace(/[^\w-]/g, '')
    .slice(0, 8);

/** Ответ на вопрос из Telegram доходит до CLI: «Завтра» в тексте результата вызова. */
async function questionRow(name, token) {
  const marker = `coexist_${name.toLowerCase()}_${stamp}`;
  const id = `toolu_c${name.toLowerCase()}_${stamp}`;
  const { question, input } = questionOf(marker);
  const turn = await runTurn({
    respond: askTurn(id, input),
    act: async () => {
      const sent = await until(
        () => sendsOf(marker, token).find((c) => buttonOf(c, 'Завтра')),
        30_000,
      );
      if (sent) press(buttonOf(sent, 'Завтра'), sent, token);
      return sent;
    },
  });
  await sleep(1_000);
  const text = bodyText(decidedOf(turn, id) && resultsOf(decidedOf(turn, id).body, id)[0]);
  check(
    name,
    `вопрос: ровно одно сообщение от ${token === ANSWERS ? 'панели' : 'моста'} (${count(marker)})`,
    sendsOf(marker).length === 1 && sendsOf(marker, token).length === 1,
    JSON.stringify({
      latency: turn.latency,
      sends: sendsOf(marker).map((c) => ({ token: c.token.split(':')[0], at: c.at })),
      trace: traceLines().filter((l) => l.toolUseId8 === short8(id)),
    }),
  );
  check(
    name,
    'вопрос: «Завтра» из Telegram дошло до CLI ответом на вопрос',
    turn.done && text.includes(`"${question}"="Завтра"`),
    JSON.stringify({ done: turn.done, result: text.slice(0, 200) }),
  );
}

try {
  // ---- подготовка: карточка Telegram и пересылка панели включены, мост в том же конфиге
  const card = await api('/integrations/telegram', 'PUT', {
    settings: { enabled: true, chatId: String(OWNER), events: ['runError'] },
    token: NOTIFY,
  });
  const relay = await api('/outside/relay', 'PATCH', { enabled: true });
  bridgeHook(true);
  const start = await relayState();
  check(
    'setup',
    `карточка сохранена, хуки панели стоят, мост добавлен; ответы выключены — enabled ${start.enabled}, switchedOn ${start.switchedOn}`,
    card.status === 200 &&
      relay.body?.installed === true &&
      start.enabled === true &&
      start.switchedOn === true,
    JSON.stringify({ card: card.status, relay: relay.body, start }),
  );

  if (row('X1')) {
    const { turn, id } = await permissionRow('X1', AGENT, RELAY_ALLOW);
    // X1r: мост ответил из Telegram и отпустил вопрос в панели — его `release` дошёл до
    // панели, и отвеченного запроса нет во «Входящих» (их же читает телефон). Порядок
    // любой: хук панели успел зарегистрировать вопрос — веха released с сессией; мост
    // ответил раньше — веха без сессии, а поздняя регистрация не перехвачена.
    const session8 = short8(turn.sessionId);
    const ours = () => traceLines().filter((l) => l.session8 === session8);
    const releasedOf = () => {
      const lines = traceLines();
      const registered = ours().some((l) => l.event === 'registered');
      return lines.find(
        (l) =>
          l.event === 'released' &&
          l.by === 'elsewhere' &&
          (l.session8 === session8 ||
            (!registered && !l.session8 && Date.parse(l.at) >= (turn.requests[0]?.at ?? Infinity))),
      );
    };
    const inboxHolds = async () => (await api('/chat/inbox')).text?.includes(`"r:${id}"`) ?? false;
    const cleared = await until(
      async () => (releasedOf() && !(await inboxHolds()) ? true : undefined),
      10_000,
      250,
    );
    check(
      'X1r',
      `мост отпустил вопрос в панели: в следе «released by elsewhere» (${ours().some((l) => l.event === 'registered') ? 'хук успел зарегистрировать' : 'мост ответил раньше регистрации'}), во «Входящих» запроса нет`,
      Boolean(session8) && Boolean(cleared),
      // След панели и след моста (тот же файл `logs/telegram-relay.jsonl` в его конфиге).
      JSON.stringify({
        inbox: await inboxHolds(),
        trace: traceLines().filter(
          (l) =>
            l.session8 === session8 ||
            l.toolUseId === id ||
            (l.event === 'released' && !l.session8),
        ),
      }),
    );
  }
  if (row('X1q')) await questionRow('X1q', AGENT);

  const panelRows = ['R2', 'X2', 'X2q', 'X4', 'R3', 'E1', 'Z1', 'Z2', 'S1', 'S2', 'S3', 'C1'].some(
    row,
  );
  if (panelRows) {
    await answersOn(ANSWERS);
    const polling = await until(
      async () => ((await answersState()) === 'polling' ? true : undefined),
      15_000,
    );
    const on = await relayState();
    check(
      'X2',
      `подготовка: бот ответов слушает — enabled ${on.enabled}, switchedOn ${on.switchedOn}`,
      polling && on.enabled === true && on.switchedOn === true,
      JSON.stringify(on),
    );
  }
  // ---- R2: опрос только что поднят — тишина держит сводки, но не вопрос хука -----------
  if (row('R2')) {
    const marker = `coexist_r2_${stamp}`;
    const id = `toolu_cr2_${stamp}`;
    const startedAt = Date.now();
    let firstAt;
    const turn = await runTurn({
      respond: writeTurn(id, marker),
      window: async () => {
        const sent = await until(() => sendsOf(marker)[0], 150_000, 250);
        firstAt = sent ? Date.now() : undefined;
        return { behavior: 'allow', updatedInput: inputOf(marker) };
      },
    });
    const ms = firstAt ? firstAt - startedAt : undefined;
    check(
      'R2',
      `в тишине после старта опроса вопрос ушёл через ${ms ?? '>150000'} мс (<15000), один отправитель — панель (${count(marker)})`,
      turn.done &&
        ms !== undefined &&
        ms < 15_000 &&
        sendsOf(marker).length === 1 &&
        sendsOf(marker, ANSWERS).length === 1,
      JSON.stringify({ done: turn.done }),
    );
  }
  if (row('X2')) await permissionRow('X2', ANSWERS, '✅ Разрешить');
  if (row('X2q')) await questionRow('X2q', ANSWERS);

  // ---- X4: ответ в окне закрывает сообщение панели ---------------------------------
  if (row('X4')) {
    const marker = `coexist_x4_${stamp}`;
    const id = `toolu_cx4_${stamp}`;
    let sent;
    const turn = await runTurn({
      respond: writeTurn(id, marker),
      window: async () => {
        sent = await until(() => sendsOf(marker, ANSWERS).find((c) => c.body.reply_markup), 30_000);
        return { behavior: 'allow', updatedInput: inputOf(marker) };
      },
      after: () =>
        until(
          () => sent && editsOf(sent.messageId, ANSWERS, '✅ Отвечено на компьютере')[0],
          20_000,
        ),
    });
    const writtenAt = resultWrittenAt(turn.sessionId, id);
    const closedMs = turn.alive && writtenAt ? turn.alive.at - writtenAt : undefined;
    check(
      'X4',
      `ответ в окне закрыл сообщение панели «✅ Отвечено на компьютере» через ${closedMs ?? '—'} мс после записи результата (≤${PANEL_PC_MS}); одно сообщение (${count(marker)})`,
      turn.done &&
        closedMs !== undefined &&
        closedMs <= PANEL_PC_MS &&
        sendsOf(marker).length === 1,
      JSON.stringify({ done: turn.done, sent: Boolean(sent) }),
    );
  }

  // ---- R3: жёсткий перезапуск панели посреди вопроса — прежняя кнопка решает --------------
  if (row('R3')) {
    const marker = `coexist_r3_${stamp}`;
    const id = `toolu_cr3_${stamp}`;
    let pressAt;
    let sent;
    let restarted = false;
    const turn = await runTurn({
      respond: writeTurn(id, marker),
      act: async () => {
        sent = await until(
          () => sendsOf(marker, ANSWERS).find((c) => buttonOf(c, '✅ Разрешить')),
          30_000,
        );
        if (!sent) return;
        await stand.restartHard();
        restarted = true;
        await until(async () => ((await answersState()) === 'polling' ? true : undefined), 20_000);
        // Хук регистрирует вопрос заново: пауза растёт от 250 мс до 2 с.
        await sleep(3_000);
        pressAt = press(buttonOf(sent, '✅ Разрешить'), sent, ANSWERS);
      },
    });
    await sleep(1_000);
    const decided = decidedOf(turn, id);
    const result = decided && resultsOf(decided.body, id)[0];
    check(
      'R3',
      `после перезапуска кнопка прежнего сообщения решила вызов за ${decided && pressAt ? decided.at - pressAt : '—'} мс (<${DECIDE_MS}), разрешено; мост молчит (${count(marker)})`,
      restarted &&
        turn.done &&
        decided &&
        pressAt &&
        decided.at - pressAt < DECIDE_MS &&
        result?.is_error !== true &&
        sendsOf(marker, AGENT).length === 0,
      JSON.stringify({
        restarted,
        done: turn.done,
        pressed: Boolean(pressAt),
        sends: sendsOf(marker).length,
        result: bodyText(result).slice(0, 200),
      }),
    );
  }
  const polling = () =>
    until(async () => ((await answersState()) === 'polling' ? true : undefined), 20_000, 250);
  const inboxHolds = async (id) => (await api('/chat/inbox')).text?.includes(`"r:${id}"`) ?? false;
  const tracedOf = (event, id) =>
    traceLines().filter((l) => l.event === event && l.toolUseId8 === short8(id));

  // ---- E1: опрос в сбое весь отрезок вокруг вопроса — шлёт мост, вернувшаяся панель молчит
  if (row('E1')) {
    const marker = `coexist_e1_${stamp}`;
    const id = `toolu_ce1_${stamp}`;
    await polling();
    tg.fault({ method: 'getUpdates', token: ANSWERS, status: 502, until: Date.now() + 600_000 });
    const broke = await until(
      async () => ((await answersState()) === 'error' ? true : undefined),
      15_000,
      250,
    );
    // Отрезок, по которому панель судит вопрос (±3 с вокруг старта хука), — целиком в сбое.
    await sleep(6_000);
    let sent;
    let pressAt;
    let back;
    let quietAfterBack;
    const turn = await runTurn({
      respond: writeTurn(id, marker),
      act: async () => {
        sent = await until(
          () => sendsOf(marker, AGENT).find((c) => buttonOf(c, RELAY_ALLOW)),
          30_000,
        );
        await until(async () => ((await inboxHolds(id)) ? true : undefined), 15_000, 250);
        await sleep(4_000);
        tg.clearFaults();
        // Опрос вернулся, пока вопрос ждёт: 20 с — дольше среза слежки (3 с), запаса на потерю
        // моста (`BRIDGE_LOST_MS`, 10 с) и сверки (5 с) вместе; живой мост за это время ждёт вызов
        // заново не меньше трёх раз — и панель всё ещё молчит.
        back = await until(
          async () => ((await answersState()) === 'polling' ? true : undefined),
          90_000,
          250,
        );
        await sleep(20_000);
        quietAfterBack = sendsOf(marker, ANSWERS).length === 0;
        if (sent) pressAt = press(buttonOf(sent, RELAY_ALLOW), sent, AGENT);
      },
    });
    tg.clearFaults();
    await sleep(1_000);
    const decided = decidedOf(turn, id);
    const result = decided && resultsOf(decided.body, id)[0];
    check(
      'E1',
      `опрос в сбое до вопроса (${broke ? 'error' : 'сбоя не было'}), вернулся при ждущем вопросе (${back ? 'polling' : 'нет'}): одно сообщение, от моста; панель молчит (${count(marker)})`,
      broke &&
        back &&
        quietAfterBack &&
        sendsOf(marker).length === 1 &&
        sendsOf(marker, AGENT).length === 1,
    );
    const watched = tracedOf('watched', id)[0];
    check(
      'E1',
      `панель уступила вопрос мосту, увидев его слежку за вызовом (${watched ? `${watched.by}${watched.ms !== undefined ? `, ${watched.ms} мс после регистрации` : ''}` : 'слежки нет'}): след «watched», затем «yielded by bridge», «unconfirmed» нет`,
      watched &&
        tracedOf('yielded', id).some((l) => l.by === 'bridge') &&
        tracedOf('unconfirmed', id).length === 0,
      JSON.stringify(traceLines().filter((l) => l.toolUseId8 === short8(id))),
    );
    const polls = tracedOf('watch-summary', id)[0];
    check(
      'E1',
      `живой мост ждал вызов заново ${polls?.count ?? '—'} раз (≥3), самый долгий разрыв ${polls?.ms ?? '—'} мс: «bridge-lost» нет, панель не слала`,
      polls &&
        polls.count >= 3 &&
        tracedOf('bridge-lost', id).length === 0 &&
        sendsOf(marker, ANSWERS).length === 0,
      JSON.stringify(traceLines().filter((l) => l.toolUseId8 === short8(id))),
    );
    check(
      'E1',
      `нажатие у моста решило право за ${decided && pressAt ? decided.at - pressAt : '—'} мс (<${DECIDE_MS}), разрешено`,
      turn.done &&
        decided &&
        pressAt &&
        decided.at - pressAt < DECIDE_MS &&
        result?.is_error !== true,
      JSON.stringify({
        done: turn.done,
        pressed: Boolean(pressAt),
        result: bodyText(result).slice(0, 200),
      }),
    );
  }

  // ---- Z1: опрос в сбое при вопросе, а мост в этой сессии выключен — шлёт панель ----------
  // Мост решает по окружению самой сессии (`CLAUDE_TG_RELAY=0`, вопрос без вариантов), панели
  // это не видно: уступка ждёт слежки моста за вызовом, её нет — вопрос шлёт панель.
  if (row('Z1')) {
    const marker = `coexist_z1_${stamp}`;
    const id = `toolu_cz1_${stamp}`;
    await polling();
    tg.fault({ method: 'getUpdates', token: ANSWERS, status: 502, until: Date.now() + 600_000 });
    const broke = await until(
      async () => ((await answersState()) === 'error' ? true : undefined),
      15_000,
      250,
    );
    await sleep(6_000);
    RELAY_ENV.CLAUDE_TG_RELAY = '0';
    let back;
    let backAt;
    let sent;
    let pressAt;
    const turn = await runTurn({
      respond: writeTurn(id, marker),
      act: async () => {
        await until(async () => ((await inboxHolds(id)) ? true : undefined), 20_000, 250);
        await sleep(4_000);
        tg.clearFaults();
        back = await until(
          async () => ((await answersState()) === 'polling' ? true : undefined),
          90_000,
          250,
        );
        backAt = Date.now();
        sent = await until(
          () => deliveredOf(marker, ANSWERS).find((c) => buttonOf(c, '✅ Разрешить')),
          30_000,
          250,
        );
        // Слать больше некому: ещё две сверки — второго сообщения нет.
        await sleep(10_000);
        if (sent) pressAt = press(buttonOf(sent, '✅ Разрешить'), sent, ANSWERS);
      },
    });
    delete RELAY_ENV.CLAUDE_TG_RELAY;
    tg.clearFaults();
    await sleep(1_000);
    const decided = decidedOf(turn, id);
    const result = decided && resultsOf(decided.body, id)[0];
    const lines = traceLines().filter((l) => l.toolUseId8 === short8(id));
    check(
      'Z1',
      `мост выключен в окружении сессии, опрос в сбое при вопросе (${broke ? 'error' : 'сбоя не было'}), вернулся (${back ? 'polling' : 'нет'}): одно сообщение, от панели, через ${sent && backAt ? sent.at - backAt : '—'} мс после возврата (${count(marker)})`,
      broke &&
        back &&
        sent &&
        deliveredOf(marker).length === 1 &&
        sendsOf(marker, AGENT).length === 0,
      JSON.stringify(lines),
    );
    check(
      'Z1',
      'уступка не подтверждена: слежки моста нет, след «unconfirmed», затем «sent»; «yielded» нет',
      tracedOf('unconfirmed', id).length === 1 &&
        tracedOf('sent', id).length >= 1 &&
        tracedOf('watched', id).length === 0 &&
        tracedOf('yielded', id).length === 0,
      JSON.stringify(lines),
    );
    check(
      'Z1',
      `нажатие решило право за ${decided && pressAt ? decided.at - pressAt : '—'} мс (<${DECIDE_MS}), разрешено`,
      turn.done &&
        decided &&
        pressAt &&
        decided.at - pressAt < DECIDE_MS &&
        result?.is_error !== true,
      JSON.stringify({
        done: turn.done,
        pressed: Boolean(pressAt),
        result: bodyText(result).slice(0, 200),
      }),
    );
  }

  // ---- Z2: мост подтвердил уступку и умер до ответа — вопрос шлёт панель ------------------
  // Убит без сигнала (на Windows так гасит taskkill и закрытый терминал): слежка за вызовом
  // кончается и не возобновляется — панель шлёт вопрос сама (след «bridge-lost»), один раз.
  if (row('Z2')) {
    const marker = `coexist_z2_${stamp}`;
    // След хранит 8 знаков id: «toolu_cz» уже у Z1.
    const id = `toolu_dz2_${stamp}`;
    await polling();
    tg.fault({ method: 'getUpdates', token: ANSWERS, status: 502, until: Date.now() + 600_000 });
    const broke = await until(
      async () => ((await answersState()) === 'error' ? true : undefined),
      15_000,
      250,
    );
    await sleep(6_000);
    let bridgeSent;
    let back;
    let yielded;
    let killed = 0;
    let killedAt;
    let sent;
    let pressAt;
    const turn = await runTurn({
      respond: writeTurn(id, marker),
      act: async (_session, cliPid) => {
        bridgeSent = await until(
          () => sendsOf(marker, AGENT).find((c) => buttonOf(c, RELAY_ALLOW)),
          30_000,
        );
        await until(async () => ((await inboxHolds(id)) ? true : undefined), 15_000, 250);
        await sleep(4_000);
        tg.clearFaults();
        back = await until(
          async () => ((await answersState()) === 'polling' ? true : undefined),
          90_000,
          250,
        );
        yielded = await until(() => tracedOf('yielded', id)[0], 20_000, 250);
        const bridges = panelHookPids(cliPid, 'telegram-ask-relay');
        killed = killPids(bridges);
        killedAt = Date.now();
        sent = await until(
          () => deliveredOf(marker, ANSWERS).find((c) => buttonOf(c, '✅ Разрешить')),
          45_000,
          250,
        );
        // Ещё две сверки: второго сообщения панели нет.
        await sleep(10_000);
        if (sent) pressAt = press(buttonOf(sent, '✅ Разрешить'), sent, ANSWERS);
      },
    });
    tg.clearFaults();
    await sleep(1_000);
    const decided = decidedOf(turn, id);
    const result = decided && resultsOf(decided.body, id)[0];
    const lines = traceLines().filter((l) => l.toolUseId8 === short8(id));
    check(
      'Z2',
      `мост прислал вопрос (${bridgeSent ? 'да' : 'нет'}), панель уступила (${yielded ? 'yielded' : 'нет'}), опрос вернулся (${back ? 'polling' : 'нет'}), мост убит (${killed} процесс): одно сообщение панели через ${sent && killedAt ? sent.at - killedAt : '—'} мс после гибели моста (${count(marker)})`,
      broke &&
        bridgeSent &&
        yielded &&
        back &&
        killed > 0 &&
        sent &&
        deliveredOf(marker, ANSWERS).length === 1 &&
        sendsOf(marker, AGENT).length === 1,
      JSON.stringify(lines),
    );
    check(
      'Z2',
      'след: «watched», «yielded by bridge», затем один «bridge-lost» и «sent»',
      tracedOf('watched', id).length === 1 &&
        tracedOf('yielded', id).some((l) => l.by === 'bridge') &&
        tracedOf('bridge-lost', id).length === 1 &&
        tracedOf('sent', id).length >= 1,
      JSON.stringify(lines),
    );
    check(
      'Z2',
      `нажатие у панели решило право за ${decided && pressAt ? decided.at - pressAt : '—'} мс (<${DECIDE_MS}), разрешено`,
      turn.done &&
        decided &&
        pressAt &&
        decided.at - pressAt < DECIDE_MS &&
        result?.is_error !== true,
      JSON.stringify({
        done: turn.done,
        pressed: Boolean(pressAt),
        result: bodyText(result).slice(0, 200),
      }),
    );
    // Убитый мост мог умереть внутри захвата замка кэша Telegram: замок остаётся, пока не устареет
    // (inbox-core, 60 с), и до тех пор ящик мостов стоит — следующий мост записал бы вопрос через ~20 с,
    // позже 12-секундного срока панели, и вышел бы дубль. Ряд ждёт того же, что ждала бы живая машина, а не
    // удаляет замок: удаление — шаг, которого в жизни нет, и оно сорвало бы замок живого держателя.
    const lock = await lockFree(`${files.TELEGRAM_CACHE_FILE}.lock`);
    check(
      'Z2',
      `замок кэша Telegram после гибели моста свободен для следующих рядов: ${lock.how === 'stale' ? `оставлен убитым мостом, устарел через ${lock.waited} мс` : lock.how === 'absent' ? `не оставлен${lock.seenHeld ? ` (освобождён через ${lock.waited} мс)` : ''}` : 'держится дольше срока'}`,
      lock.how !== 'held',
      JSON.stringify(lock),
    );
  }

  // ---- S1: первая отправка панели отказана — повтор, мост молчит --------------------------
  if (row('S1')) {
    const marker = `coexist_s1_${stamp}`;
    const id = `toolu_cs1_${stamp}`;
    await polling();
    tg.fault({ method: 'sendMessage', token: ANSWERS, status: 502, times: 1 });
    let pressAt;
    let sent;
    const turn = await runTurn({
      respond: writeTurn(id, marker),
      act: async () => {
        sent = await until(
          () => deliveredOf(marker, ANSWERS).find((c) => buttonOf(c, '✅ Разрешить')),
          45_000,
          250,
        );
        if (sent) pressAt = press(buttonOf(sent, '✅ Разрешить'), sent, ANSWERS);
      },
    });
    tg.clearFaults();
    await sleep(1_000);
    const failed = sendsOf(marker, ANSWERS).find((c) => c.faulted);
    const retryMs = failed && sent ? sent.at - failed.at : undefined;
    const decided = decidedOf(turn, id);
    const result = decided && resultsOf(decided.body, id)[0];
    check(
      'S1',
      `отправка отказана (502), сообщение панели пришло через ${retryMs ?? '—'} мс (<15000); мост молчит (${count(marker)})`,
      failed &&
        retryMs !== undefined &&
        retryMs < 15_000 &&
        deliveredOf(marker).length === 1 &&
        sendsOf(marker, AGENT).length === 0,
    );
    check(
      'S1',
      `нажатие решило право за ${decided && pressAt ? decided.at - pressAt : '—'} мс (<${DECIDE_MS}), разрешено`,
      turn.done &&
        decided &&
        pressAt &&
        decided.at - pressAt < DECIDE_MS &&
        result?.is_error !== true,
      JSON.stringify({
        done: turn.done,
        pressed: Boolean(pressAt),
        result: bodyText(result).slice(0, 200),
      }),
    );
  }

  // ---- S2: Telegram отказывает панели в отправке — новый вопрос шлёт мост, панель молчит ----
  if (row('S2')) {
    const first = `coexist_s2a_${stamp}`;
    // След хранит 8 знаков id: у каждого вопроса строки свой префикс (S1 — toolu_cs).
    const firstId = `toolu_ya_${stamp}`;
    const marker = `coexist_s2b_${stamp}`;
    const id = `toolu_yb_${stamp}`;
    await polling();
    tg.fault({ method: 'sendMessage', token: ANSWERS, status: 502, until: Date.now() + 600_000 });
    // Настоящий сбой Telegram отказывает любой записи в чат — и проверке «печатает…» тоже.
    tg.fault({
      method: 'sendChatAction',
      token: ANSWERS,
      status: 502,
      until: Date.now() + 600_000,
    });
    // Первый вопрос: панель пробует отправить, Telegram отказывает — опрос больше не покрывает.
    let refusedFirst;
    await runTurn({
      respond: writeTurn(firstId, first),
      window: async () => {
        refusedFirst = await until(
          () => sendsOf(first, ANSWERS).find((c) => c.faulted),
          30_000,
          100,
        );
        // Отрезок следующего вопроса (±3 с вокруг старта хука) — целиком после отказа, как в E1:
        // смена покрытия внутри отрезка судится в пользу панели (дубль, но не потеря).
        await sleep(6_000);
        return { behavior: 'allow', updatedInput: inputOf(first) };
      },
    });
    let sent;
    let pressAt;
    let quietAfterBack;
    const turn = await runTurn({
      respond: writeTurn(id, marker),
      act: async () => {
        sent = await until(
          () => sendsOf(marker, AGENT).find((c) => buttonOf(c, RELAY_ALLOW)),
          30_000,
        );
        await until(async () => ((await inboxHolds(id)) ? true : undefined), 15_000, 250);
        // Первый вопрос панель забыла (ответ в окне; хук отпустил или замолчал, до 15 с) — иначе
        // покрытие вернула бы его запоздалая отправка, а не проверка «печатает…».
        await until(async () => ((await inboxHolds(firstId)) ? undefined : true), 30_000, 250);
        // Telegram снова принимает: две сверки — панель уступленный вопрос всё равно не шлёт.
        tg.clearFaults();
        await sleep(12_000);
        quietAfterBack = sendsOf(marker, ANSWERS).length === 0;
        if (sent) pressAt = press(buttonOf(sent, RELAY_ALLOW), sent, AGENT);
      },
    });
    tg.clearFaults();
    await sleep(1_000);
    // Слать панели нечего: обещание доставки возвращает проверка «печатает…» по расписанию
    // повторов (до минуты), а не новая отправка.
    const backFrom = Date.now();
    const covering = await until(
      async () => ((await relayState()).enabled === true ? true : undefined),
      90_000,
      500,
    );
    const backMs = Date.now() - backFrom;
    const probes = tg.callsOf('sendChatAction').filter((c) => c.token === ANSWERS && !c.faulted);
    check(
      'S2',
      `Telegram снова принимает, слать нечего: панель снова обещает доставку через ${covering ? backMs : '—'} мс (<90000), удачных проверок «печатает» ${probes.length}`,
      covering && probes.length >= 1,
      JSON.stringify(await relayState()),
    );
    const decided = decidedOf(turn, id);
    const result = decided && resultsOf(decided.body, id)[0];
    check(
      'S2',
      `отправка панели отказана (${refusedFirst ? '502' : 'отказа не было'}), следующий вопрос: одно сообщение, от моста; панель не пробовала и после возврата Telegram (${count(marker)})`,
      Boolean(refusedFirst) &&
        quietAfterBack &&
        sendsOf(marker).length === 1 &&
        sendsOf(marker, AGENT).length === 1,
      JSON.stringify(traceLines().filter((l) => l.toolUseId8 === short8(id))),
    );
    const watched = tracedOf('watched', id)[0];
    check(
      'S2',
      `панель уступила вопрос мосту, увидев его слежку за вызовом (${watched ? `${watched.by}${watched.ms !== undefined ? `, ${watched.ms} мс после регистрации` : ''}` : 'слежки нет'}): след «watched», затем «yielded by bridge»`,
      watched &&
        tracedOf('yielded', id).some((l) => l.by === 'bridge') &&
        tracedOf('unconfirmed', id).length === 0,
      JSON.stringify(traceLines().filter((l) => l.toolUseId8 === short8(id))),
    );
    check(
      'S2',
      `нажатие у моста решило право за ${decided && pressAt ? decided.at - pressAt : '—'} мс (<${DECIDE_MS}), разрешено`,
      turn.done &&
        decided &&
        pressAt &&
        decided.at - pressAt < DECIDE_MS &&
        result?.is_error !== true,
      JSON.stringify({
        done: turn.done,
        pressed: Boolean(pressAt),
        result: bodyText(result).slice(0, 200),
      }),
    );
  }

  // ---- S3: отправка отказана, в окне ответили, Telegram снова принимает — поздно не шлёт ----
  if (row('S3')) {
    const marker = `coexist_s3_${stamp}`;
    const id = `toolu_za_${stamp}`;
    await polling();
    // Telegram отказывает, пока в окне не ответят и результат не ляжет в транскрипт.
    tg.fault({ method: 'sendMessage', token: ANSWERS, status: 502, until: Date.now() + 600_000 });
    let refused;
    let killed = 0;
    let recoveredAt;
    const turn = await runTurn({
      respond: writeTurn(id, marker),
      window: async (_request, cliPid) => {
        await until(async () => ((await inboxHolds(id)) ? true : undefined), 15_000, 250);
        const hooks = panelHookPids(cliPid);
        refused = await until(() => sendsOf(marker, ANSWERS).find((c) => c.faulted), 30_000, 100);
        // Хук панели гаснет, не отпустив вопрос: запись в панели живёт ещё до 15 с тишины.
        killed = killPids(hooks);
        return { behavior: 'allow', updatedInput: inputOf(marker) };
      },
      after: async (sessionId) => {
        await until(() => resultWrittenAt(sessionId, id), 10_000, 100);
        // Ответ окна в транскрипте, хук погас секунды назад: Telegram снова принимает внутри
        // `HOOK_SILENT_MS`, повтор отправки (через 5, затем 10 с) застаёт запись живой.
        tg.clearFaults();
        recoveredAt = Date.now();
        return true;
      },
    });
    tg.clearFaults();
    const writtenAt = resultWrittenAt(turn.sessionId, id);
    // 20 с после возврата Telegram покрывают и повторы, и весь срок тишины хука.
    await sleep(Math.max(0, (recoveredAt ?? Date.now()) + 20_000 - Date.now()));
    const late = deliveredOf(marker, ANSWERS);
    const trace = traceLines().filter((l) => l.toolUseId8 === short8(id));
    check(
      'S3',
      `отправка отказана (${refused ? '502' : 'отказа не было'}), хук панели погашен без отпускания (${killed}), в окне ответили, Telegram снова принимает: поздних сообщений панели ${late.length}, мост молчит (${count(marker)})`,
      Boolean(refused) &&
        killed >= 1 &&
        writtenAt !== undefined &&
        late.length === 0 &&
        sendsOf(marker, AGENT).length === 0,
      JSON.stringify({
        trace,
        refusedMsBeforeResult: refused && writtenAt ? writtenAt - refused.at : undefined,
        recoveredMsAfterResult: recoveredAt && writtenAt ? recoveredAt - writtenAt : undefined,
        lateAfterResultMs: late.map((c) => c.at - (writtenAt ?? 0)),
      }),
    );
    check(
      'S3',
      'вопрос закрыт как отвеченный на компьютере по транскрипту: след released by pc-result, closed by pc-unsent',
      trace.some((l) => l.event === 'released' && l.by === 'pc-result') &&
        trace.some((l) => l.event === 'closed' && l.by === 'pc-unsent'),
      JSON.stringify(trace),
    );
    const decided = decidedOf(turn, id);
    check(
      'S3',
      'ответ в окне решил вызов',
      turn.done && decided && resultsOf(decided.body, id)[0]?.is_error !== true,
      JSON.stringify({ done: turn.done }),
    );
    // Следующая строка ждёт панель, снова обещающую доставку (проверка «печатает…»).
    await until(
      async () => ((await relayState()).enabled === true ? true : undefined),
      90_000,
      500,
    );
  }

  // ---- C1: отправка отказана, затем 409 — уступленный панели вопрос уходит без опроса ------
  if (row('C1')) {
    const marker = `coexist_c1_${stamp}`;
    const id = `toolu_cc1_${stamp}`;
    await polling();
    tg.fault({ method: 'sendMessage', token: ANSWERS, status: 502, times: 1 });
    let owed;
    let conflict;
    const turn = await runTurn({
      respond: writeTurn(id, marker),
      window: async () => {
        const failed = await until(
          () => sendsOf(marker, ANSWERS).find((c) => c.faulted),
          30_000,
          100,
        );
        if (failed) tg.fault({ method: 'getUpdates', token: ANSWERS, status: 409, times: 1 });
        conflict = await until(
          async () => ((await answersState()) === 'conflict' ? true : undefined),
          15_000,
          200,
        );
        owed = await until(() => deliveredOf(marker, ANSWERS)[0], 15_000, 200);
        // Опрос стоит — нажатие не дойдёт; решает окно на компьютере.
        return { behavior: 'allow', updatedInput: inputOf(marker) };
      },
    });
    tg.clearFaults();
    await sleep(3_000);
    const decided = decidedOf(turn, id);
    check(
      'C1',
      `отправка отказана, опрос встал на 409 (${conflict ? 'conflict' : 'нет'}): вопрос ушёл от панели один раз, мост молчит (${count(marker)})`,
      conflict &&
        Boolean(owed) &&
        deliveredOf(marker).length === 1 &&
        deliveredOf(marker, ANSWERS).length === 1 &&
        sendsOf(marker, AGENT).length === 0,
      JSON.stringify(traceLines().filter((l) => l.toolUseId8 === short8(id))),
    );
    check(
      'C1',
      'ответ в окне решил вызов',
      turn.done && decided && resultsOf(decided.body, id)[0]?.is_error !== true,
      JSON.stringify({ done: turn.done }),
    );
    // Дальше опрос снова нужен живым: настройка заново поднимает его после 409.
    await answersOn(ANSWERS);
    await polling();
  }
  if (panelRows) await answersOff();

  // ---- X3: тот же бот — панель отказывает, мост шлёт сам ------------------------------
  if (row('X3')) {
    const channel = join(stand.cfg, 'channels', 'telegram');
    mkdirSync(channel, { recursive: true });
    writeFileSync(join(channel, '.env'), `TELEGRAM_BOT_TOKEN=${AGENT}\n`);
    await answersOn(AGENT);
    await api('/integrations/telegram/answers/restart', 'POST', {});
    const same = await until(
      async () => ((await answersState()) === 'same-bot' ? true : undefined),
      15_000,
    );
    const refused = await relayState();
    check(
      'X3',
      `подготовка: same-bot — enabled ${refused.enabled} при switchedOn ${refused.switchedOn}`,
      same && refused.enabled === false && refused.switchedOn === true,
      JSON.stringify({ refused, state: await answersState() }),
    );
    await permissionRow('X3', AGENT, RELAY_ALLOW);
    rmSync(join(channel, '.env'), { force: true });
    await answersOff();
  }

  // ---- X6: конец хода с вопросом при мосте в настройках ----------------------------------
  if (row('X6')) {
    const marker = `${stamp}x6`;
    const question = `Схему поправил. Применить миграцию ${marker} к базе разработки сейчас или после ревью?`;
    const turn = await runTurn({ respond: () => say(question) });
    const path = stopNote(turn);
    const note = await until(() => sendsOf(marker, AGENT)[0], 20_000, 250);
    await sleep(PANEL_SETTLE_WAIT_MS);
    check(
      'X6',
      `мост в настройках: одна заметка моста, карточки панели нет (${count(marker)})`,
      Boolean(path) && Boolean(note) && sendsOf(marker).length === 1,
      JSON.stringify({ path: Boolean(path), done: turn.done }),
    );
  }

  // ---- X6c: мост стоит, а писать ему нечем (секретов нет) — пишет панель ----------------
  if (row('X6c')) {
    renameSync(SECRETS, SECRETS_AWAY);
    try {
      const marker = `${stamp}x6c`;
      const question = `Сборка готова. Запушить ветку ${marker} в origin сейчас или после ревью?`;
      const turn = await runTurn({ respond: () => say(question) });
      const path = stopNote(turn);
      const card = await until(
        () => sendsOf(marker, NOTIFY)[0],
        PANEL_SETTLE_WAIT_MS + 10_000,
        500,
      );
      await sleep(2_000);
      check(
        'X6c',
        `мост без бота и чата промолчал: одна карточка панели «Агент ждёт вас» (${count(marker)})`,
        Boolean(path) &&
          Boolean(card) &&
          sendsOf(marker).length === 1 &&
          textOf(card).includes('Агент ждёт вас'),
        JSON.stringify({ path: Boolean(path), done: turn.done }),
      );
    } finally {
      renameSync(SECRETS_AWAY, SECRETS);
    }
  }

  // ---- X6w: мост стоит, но «Жду отмашки» он ожиданием не считает — пишет панель -----------
  if (row('X6w')) {
    const marker = `${stamp}x6w`;
    // Метка — в строке ожидания: карточка панели цитирует только её.
    const text = `Миграция готова.\n\nЖду отмашки, чтобы применить ${marker}.`;
    const turn = await runTurn({ respond: () => say(text) });
    const path = stopNote(turn);
    const card = await until(() => sendsOf(marker, NOTIFY)[0], PANEL_SETTLE_WAIT_MS + 10_000, 500);
    await sleep(2_000);
    check(
      'X6w',
      `мост промолчал о ходе («Жду отмашки»): одна карточка панели «Агент ждёт вас» (${count(marker)})`,
      Boolean(path) &&
        Boolean(card) &&
        sendsOf(marker).length === 1 &&
        textOf(card).includes('Агент ждёт вас'),
      JSON.stringify({
        path: Boolean(path),
        done: turn.done,
        card: textOf(card ?? {}).slice(0, 200),
      }),
    );
  }

  // ---- X6n: моста нет — «Агент ждёт вас» шлёт панель ------------------------------------
  if (row('X6n')) {
    bridgeHook(false);
    const marker = `${stamp}x6n`;
    const question = `Тесты зелёные. Публиковать ${marker} сейчас или подождать ревью?`;
    await runTurn({ respond: () => say(question) });
    const card = await until(() => sendsOf(marker, NOTIFY)[0], PANEL_SETTLE_WAIT_MS + 10_000, 500);
    await sleep(2_000);
    check(
      'X6n',
      `моста нет: одна карточка панели «Агент ждёт вас» (${count(marker)})`,
      Boolean(card) && sendsOf(marker).length === 1 && textOf(card).includes('Агент ждёт вас'),
      textOf(card ?? {}).slice(0, 200),
    );
    bridgeHook(true);
  }
} catch (err) {
  check('run', 'сценарий дошёл до конца', false, err?.stack ?? String(err));
} finally {
  await stand.stop();
  await tg.close();
  rmSync(TMP, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}

/** `<projects>/<имя каталога>/<сессия>.jsonl` — по имени: как CLI кодирует путь, его дело. */
function findTranscript(root, sessionId) {
  for (const dir of existsSync(root) ? readdirSync(root) : []) {
    const path = join(root, dir, `${sessionId}.jsonl`);
    if (existsSync(path)) return path;
  }
  return undefined;
}

// Таблица по строкам: строка держит, только если держат все её проверки.
const table = new Map();
for (const r of rows) table.set(r.row, (table.get(r.row) ?? true) && r.ok);
console.log('\n| строка | итог |\n|---|---|');
for (const [name, ok] of table) console.log(`| ${name} | ${ok ? 'PASS' : 'FAIL'} |`);
const failed = rows.filter((r) => !r.ok).length;
console.log(`\n${rows.length - failed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
