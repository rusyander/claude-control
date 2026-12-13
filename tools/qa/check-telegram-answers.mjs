/**
 * Ответы из Telegram на одноразовой панели — весь путь: запрос прав сессии вне
 * панели (терминал, VS Code) → хук пересылки панели → сводка «Вопросы» → опрос
 * бота → сообщение владельцу с кнопками → нажатие → решение дошло до хука,
 * то есть до CLI.
 *
 * С этапа 10 ход `/chat` — задача ядра, и вопрос права ядра непривязанный чат Telegram
 * только сообщает (ответ ядру — в панели, с телефона или кнопками после привязки,
 * `check-telegram-core.mjs`). Кнопки Telegram остались у
 * запросов, которые решает панель; здесь — запрос сессии вне панели: его держит
 * НАСТОЯЩИЙ хук `outside-relay-hook.mjs` (Claude Code запускает его так же — со
 * строкой JSON во входе), транскрипт сессии лежит в доме стенда, как его пишет CLI.
 * Подменены только внешние края: сам Claude Code (транскрипт + запуск хука) и
 * сервер Telegram (заглушка по `AGENTDECK_TELEGRAM_API`, с очередью
 * `getUpdates`). Пересылка, сводка, опрос, подпись кнопок, проверка владельца,
 * применение ответа — настоящие.
 *
 * Ожидается:
 *   - GET /outside/relay: `enabled` true, пока опрос слушает, false при same-bot при
 *     `switchedOn` true (R-cover) — по нему уступает другой мост в Telegram;
 *   - два висящих запроса прав, которые держит хук, уходят СРАЗУ (`afterMinutes: 3`),
 *     каждый своим сообщением: «✅ Разрешить» / «⛔ Запретить» / «✍️ Свой ответ» (R-now);
 *   - «✍️ Свой ответ» → reply → хук вывел CLI deny с текстом владельца (R-custom);
 *   - вызов из файла субагента дошёл с «· субагент» в заголовке (R-subagent);
 *   - ответ в окне (результат вызова в транскрипте) — «✅ Отвечено на компьютере» за
 *     обход (R-pc); с AGENTDECK_TREE хук молчит и запрос не регистрирует (R-core);
 *   - нажатие не владельца (чужой чат или чужой отправитель) молча отброшено:
 *     ни всплывающей строки, ни решения;
 *   - нажатие владельца решает запрос: хук вывел CLI allow, сообщение
 *     свёрнуто в «✅ Разрешено»; повтор той же кнопки — «Уже отвечено», второго
 *     решения нет; «⛔ Запретить» субагенту — хук вывел deny, кнопки сняты;
 *   - вопрос ядра (ядро стенда поднимает задачу с открытым вопросом), чат ядру не
 *     привязан — приходит в Telegram только уведомлением: «Ядро ждёт ответа», без кнопок, и
 *     сообщения с кнопками про него нет;
 *   - вебхук у бота — статус `webhook`, `deleteWebhook` не звался ни разу;
 *   - 409 на опросе — статус `conflict`, опрос стоит (без повторов вплотную);
 *   - бот тот же, что у канала Telegram агента, — статус `same-bot` с
 *     «для ответов из Telegram нужен отдельный бот», опроса нет;
 *   - маршрута, принимающего ответ локально, нет;
 *   - подключение по /start (бот карточки): окно ждёт, /start из группы и
 *     /start без кода окна — не кандидат, личный /start с кодом — кандидат, до подтверждения настройки не тронуты,
 *     подтверждение пишет чат уведомлений и владельца ответов, бот здоровается;
 *   - /status нового владельца — сообщение «Работают… Ждут тебя…», чужой
 *     /status — тишина; меню команд бот получает при старте опроса;
 *   - токен бота не встречается ни в журнале панели, ни в ответах API, ни в
 *     файлах её дома (хранилище ключей шифрует).
 *
 * Запуск: node tools/qa/check-telegram-answers.mjs
 */
import { spawn, spawnSync } from 'node:child_process';
import {
  appendFileSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { REPO, runOnStand, wait } from './throwaway-stand.mjs';
import { startBotStub } from './telegram-bot-stub.mjs';

const OWNER = 424242;
const STRANGER = 999001;
const TOKEN = '7000001:QA_answers_token_secret_ABCDEFGH';
/** Бот карточки Telegram — его слушает окно подключения по /start. */
const NOTIFY_TOKEN = '7000002:QA_notify_token_secret_ABCDEFGH';
const CONNECTED = 555777;
const SESSION = '5e551000-0000-4000-8000-0000000000a7';
/** Вызовы сессии: два — пара сообщений, третий — ответ в окне (R-pc), четвёртый — сессия ядра (R-core). */
const COMMANDS = ['rm -rf build', 'rm -rf dist', 'rm -rf coverage', 'rm -rf tmp'];
/** Вызов субагента — только в его собственном файле (R-subagent). */
const SUB_AGENT = 'a7c0ffee';
const SUB_COMMAND = 'rm -rf .cache';
/** Заголовок задачи ядра с открытым вопросом — по нему находится уведомление о ней. */
const CORE_TITLE = 'Вопрос ядра посреди хода';
/** Хук пересылки — тот самый файл, который панель ставит в настройки Claude Code. */
const RELAY_HOOK = join(REPO, 'apps/server/src/domains/chat/outside-relay/outside-relay-hook.mjs');

/** Запись CLI о вызове Bash — так её пишет и сессия, и файл субагента. */
function toolUseRecord(cwd, command, id) {
  return (
    JSON.stringify({
      sessionId: SESSION,
      cwd,
      type: 'assistant',
      uuid: `a-${id}`,
      timestamp: new Date().toISOString(),
      message: {
        role: 'assistant',
        stop_reason: 'tool_use',
        content: [{ type: 'tool_use', id, name: 'Bash', input: { command } }],
      },
    }) + '\n'
  );
}

/** Результат вызова в транскрипте — CLI пишет его, когда в окне ответили. */
function toolResultRecord(cwd, id) {
  return (
    JSON.stringify({
      sessionId: SESSION,
      cwd,
      type: 'user',
      uuid: `r-${id}`,
      timestamp: new Date().toISOString(),
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] },
    }) + '\n'
  );
}

/** Транскрипт сессии вне панели, как его пишет CLI: вызовы Bash разом, результатов ещё нет. */
function transcript(cwd, at) {
  const base = { sessionId: SESSION, cwd, version: '2.1.295', entrypoint: 'cli' };
  const records = [
    {
      ...base,
      type: 'user',
      uuid: 'u1',
      timestamp: at,
      message: { role: 'user', content: 'почисти сборку' },
    },
    {
      ...base,
      type: 'assistant',
      uuid: 'a1',
      timestamp: at,
      message: {
        role: 'assistant',
        stop_reason: 'tool_use',
        content: COMMANDS.map((command, i) => ({
          type: 'tool_use',
          id: `toolu_qa_tg_${i + 1}`,
          name: 'Bash',
          input: { command },
        })),
      },
    },
  ];
  return records.map((record) => JSON.stringify(record)).join('\n') + '\n';
}

/** Запущенные хуки — снимаются в конце, даже если проверка упала посреди ожидания. */
const hooks = [];

/**
 * Запуск хука так, как его запускает Claude Code на `PermissionRequest`: строка JSON во вход,
 * решение — JSON в выходе. Хук сам ждёт решения срезами `/wait`, поэтому живёт до нажатия.
 */
function startHook({ apiUrl, tokenFile, transcriptPath, cwd, command, agentId, env = {} }) {
  // Проверку могут запустить из сессии ядра: её AGENTDECK_TREE заставил бы хук молчать.
  const base = { ...process.env };
  delete base.AGENTDECK_TREE;
  const child = spawn(process.execPath, [RELAY_HOOK, '--url', apiUrl, '--token-file', tokenFile], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...base, ...env },
  });
  let out = '';
  child.stdout.on('data', (chunk) => (out += chunk));
  child.stdin.end(
    JSON.stringify({
      hook_event_name: 'PermissionRequest',
      session_id: SESSION,
      transcript_path: transcriptPath,
      cwd,
      tool_name: 'Bash',
      tool_input: { command },
      ...(agentId ? { agent_id: agentId } : {}),
    }),
  );
  const hook = {
    command,
    child,
    exited: () => child.exitCode !== null,
    output: () => out,
    /** Что хук отдал CLI: allow / deny; пусто — решения не было. */
    behavior: () => {
      try {
        return JSON.parse(out).hookSpecificOutput?.decision?.behavior;
      } catch {
        return undefined;
      }
    },
  };
  hooks.push(hook);
  return hook;
}

// ---- заглушка Bot API ---------------------------------------------------------------------------
const tgStub = await startBotStub({
  botId: 7000001,
  username: 'qa_answers_bot',
  tokens: [TOKEN, NOTIFY_TOKEN],
  owner: OWNER,
});
const { bot, callsOf, say, press } = tgStub;
const tgPort = tgStub.port;
const tg = { close: () => void tgStub.close() };
async function until(probe, ms = 20_000, step = 200) {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await probe();
    if (value || Date.now() > deadline) return value;
    await wait(step);
  }
}

/** Все файлы дома стенда, кроме фальшивого CLI: токен в открытом виде не должен лежать нигде. */
function filesUnder(dir, skip) {
  const found = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (skip.includes(path)) continue;
    let info;
    try {
      info = statSync(path);
    } catch {
      continue;
    }
    if (info.isDirectory()) found.push(...filesUnder(path, skip));
    else if (info.size < 5_000_000) found.push(path);
  }
  return found;
}

try {
  await runOnStand(
    {
      label: 'tg-answers',
      // Своё ядро стенда — источник вопроса ядра (задача с открытым вопросом поднимается при старте).
      core: true,
      web: false,
      env: {
        AGENTDECK_CORE_SUPERVISE: '0',
        AGENTDECK_TELEGRAM_API: `http://127.0.0.1:${tgPort}`,
        // Две минуты тишины после старта панели (B7) стенду ждать незачем.
        AGENTDECK_TELEGRAM_SEND_GRACE_MS: '0',
      },
      seed: ({ root, cfg, coreHome }) => {
        const project = join(root, 'qa-tg-app');
        mkdirSync(project, { recursive: true });
        // Транскрипт — там, где его ищет сводка: `<конфиг>/projects/<каталог проекта>/<сессия>.jsonl`.
        const dir = join(cfg, 'projects', project.replace(/[^a-zA-Z0-9]/g, '-'));
        mkdirSync(dir, { recursive: true });
        writeFileSync(
          join(dir, `${SESSION}.jsonl`),
          transcript(project, new Date(Date.now() - 30_000).toISOString()),
          'utf8',
        );
        const out = spawnSync(
          process.execPath,
          [
            '--experimental-strip-types',
            '--no-warnings',
            join(REPO, 'tools/qa/core-ask-seed.mjs'),
            coreHome,
            CORE_TITLE,
          ],
          { encoding: 'utf8' },
        );
        if (out.status !== 0) throw new Error(`core-ask-seed: ${out.stderr}`);
      },
    },
    async (stand, check) => {
      const project = join(stand.root, 'qa-tg-app');
      const transcriptPath = join(
        stand.cfg,
        'projects',
        project.replace(/[^a-zA-Z0-9]/g, '-'),
        `${SESSION}.jsonl`,
      );
      const responses = [];
      const api = async (path, init) => {
        const reply = await stand.api(path, init);
        responses.push(reply.text);
        return reply;
      };
      const view = async () => (await api('/integrations/telegram/answers')).body;
      /** Решение по команде — то, что хук отдал CLI; хук ещё ждёт — решения нет. */
      const outcome = (command) => {
        const hook = hooks.find((one) => one.command === command);
        return hook?.exited() ? { via: 'хук', behavior: hook.behavior() ?? 'нет' } : undefined;
      };
      const toolUseOf = (command) => `toolu_qa_tg_${COMMANDS.indexOf(command) + 1}`;

      // ── настройка ────────────────────────────────────────────────────
      // Главный выключатель карточки Telegram: выключена — ответы не слушают.
      const cardOn = await api('/integrations/telegram', {
        method: 'PUT',
        body: { settings: { enabled: true, chatId: String(OWNER), events: ['runError'] } },
      });
      check('карточка Telegram включена', cardOn.status === 200, cardOn.text.slice(0, 300));
      const saved = await api('/integrations/telegram/answers', {
        method: 'PUT',
        body: { enabled: true, afterMinutes: 3, ownerId: String(OWNER), token: TOKEN },
      });
      check('настройка сохранена', saved.status === 200, saved.text.slice(0, 300));
      const started = await until(async () => {
        const current = await view();
        return current?.status?.state === 'polling' ? current : undefined;
      }, 10_000);
      check(
        'опрос пошёл: статус polling, бот @qa_answers_bot, токен только маской',
        started?.status?.bot === '@qa_answers_bot' &&
          started?.hasToken === true &&
          typeof started?.maskedToken === 'string' &&
          !started.maskedToken.includes(TOKEN),
        JSON.stringify(started),
      );
      check(
        'вызовы Bot API идут с сохранённым токеном',
        bot.calls.length > 0 && bot.calls.every((call) => call.tokenOk),
      );
      const relay = await api('/outside/relay', { method: 'PATCH', body: { enabled: true } });
      check(
        'пересылка сессий вне панели включена, хуки стоят в настройках Claude Code стенда',
        relay.status === 200 && relay.body?.enabled === true && relay.body?.installed === true,
        relay.text.slice(0, 300),
      );

      // ── R-cover: панель сама шлёт вопросы сессий вне панели ─────────
      // Другой мост в Telegram (личный хук, канал агента) уступает по полю enabled.
      const covered = await api('/outside/relay');
      check(
        'R-cover: GET /outside/relay — enabled true, пока опрос ответов слушает; токена в ответе нет',
        covered.body?.enabled === true && !covered.text.includes(TOKEN.split(':')[1]),
        covered.text.slice(0, 300),
      );

      // ── R-now: вопрос хука — сразу и своим сообщением ────────────────
      // «Если не ответил в панели за 3 мин» — про чаты панели; запрос, который держит
      // хук сессии вне панели, уходит в ближайший обход, каждый отдельным сообщением.
      const tokenFile = join(stand.home, '.agentdeck', 'api-token');
      const hookAt = Date.now();
      for (const command of [COMMANDS[0], COMMANDS[1]]) {
        startHook({ apiUrl: stand.apiUrl, tokenFile, transcriptPath, cwd: project, command });
      }
      const withButtons = () => callsOf('sendMessage').filter((call) => call.body.reply_markup);
      const pair = await until(
        () => (withButtons().length >= 2 ? withButtons() : undefined),
        30_000,
      );
      const pairMs = Date.now() - hookAt;
      check(
        'сообщения с кнопками ушли владельцу',
        Boolean(pair) && pair.every((call) => call.body.chat_id === String(OWNER)),
        JSON.stringify({
          sent: callsOf('sendMessage').map((call) => call.body),
          hooks: hooks.map((one) => ({ exited: one.exited(), out: one.output() })),
        }).slice(0, 900),
      );
      if (!pair) return;
      const messageOf = (command) =>
        withButtons().find((call) => String(call.body.text ?? '').includes(command));
      const buttonsOf = (call) => (call?.body.reply_markup?.inline_keyboard ?? []).flat();
      const labelsOf = (call) => buttonsOf(call).map((one) => one.text);
      const buttonOf = (call, label) => buttonsOf(call).find((one) => one.text === label);
      const [first, second] = [COMMANDS[0], COMMANDS[1]];
      const firstMessage = messageOf(first);
      const secondMessage = messageOf(second);
      check(
        `R-now: при «за 3 мин» оба запроса хука ушли за ${Math.round(pairMs / 1000)} с, каждый своим сообщением: «✅ Разрешить», «⛔ Запретить», «✍️ Свой ответ»`,
        pair.length === 2 &&
          pairMs < 30_000 &&
          firstMessage !== secondMessage &&
          [firstMessage, secondMessage].every(
            (call) => labelsOf(call).join('|') === '✅ Разрешить|⛔ Запретить|✍️ Свой ответ',
          ),
        JSON.stringify(pair.map((call) => ({ text: call.body.text, buttons: labelsOf(call) }))),
      );
      check(
        'данные кнопок не длиннее 64 байт',
        pair.every((call) =>
          buttonsOf(call).every((one) => Buffer.byteLength(one.callback_data, 'utf8') <= 64),
        ),
      );
      const allow1 = buttonOf(firstMessage, '✅ Разрешить');
      const custom2 = buttonOf(secondMessage, '✍️ Свой ответ');

      // ── чужие нажатия ────────────────────────────────────────────────
      const strangerA = press(allow1.callback_data, firstMessage.messageId, {
        from: STRANGER,
        chat: STRANGER,
      });
      const strangerB = press(allow1.callback_data, firstMessage.messageId, {
        from: STRANGER,
        chat: OWNER,
      });
      await wait(3_000);
      const toasts = () => callsOf('answerCallbackQuery').map((call) => call.body);
      const strangerOutcome = await Promise.all([first, second].map(outcome));
      check(
        'нажатие не владельца (чужой чат, чужой отправитель) отброшено молча',
        !toasts().some((one) => [strangerA, strangerB].includes(one.callback_query_id)) &&
          strangerOutcome.every((one) => one === undefined),
        JSON.stringify({ toasts: toasts(), strangerOutcome }),
      );

      // ── нажатие владельца ────────────────────────────────────────────
      const ownerPress = press(allow1.callback_data, firstMessage.messageId);
      const allowed = await until(() => outcome(first));
      check(
        `«Разрешить» владельца решило запрос: ${first} → allow (${allowed?.via ?? 'нет решения'})`,
        allowed?.behavior === 'allow',
        JSON.stringify({ allowed, hooks: hooks.map((one) => one.output()) }),
      );
      // Отвечено всё — сообщение свёрнуто: строка итога, без разметки и кнопок.
      // Вид строки — `compose.ts`: «✅ Разрешено 15:54 · git push · 📁 shop · Терминал · сессия».
      const collapsed = (mark, command) =>
        new RegExp(`^${mark} \\d\\d:\\d\\d · ${command} · 📁 qa-tg-app · .+$`);
      const editOf = (messageId, mark) =>
        callsOf('editMessageText').find(
          (call) => call.body.message_id === messageId && call.body.text?.includes(mark),
        );
      const editedAllowed = await until(() => editOf(firstMessage.messageId, '✅ Разрешено'));
      check(
        'сообщение первого свёрнуто в одну строку «✅ Разрешено …», без кнопок; второе не тронуто',
        Boolean(editedAllowed) &&
          collapsed('✅ Разрешено', first).test(editedAllowed.body.text) &&
          (editedAllowed.body.reply_markup?.inline_keyboard ?? []).length === 0 &&
          !callsOf('editMessageText').some(
            (call) => call.body.message_id === secondMessage.messageId,
          ),
        JSON.stringify(callsOf('editMessageText').map((call) => call.body)),
      );
      check(
        'всплывающая строка на нажатие владельца есть',
        Boolean(await until(() => toasts().find((one) => one.callback_query_id === ownerPress))),
      );

      const replay = press(allow1.callback_data, firstMessage.messageId);
      const replayToast = await until(() =>
        toasts().find((one) => one.callback_query_id === replay),
      );
      // Решение пересылка отдаёт хуку один раз и забывает запрос: второму решению некуда лечь.
      const afterReplay = await api(
        `/outside/asks/${encodeURIComponent(toolUseOf(first))}/wait?ms=1000`,
      );
      check(
        'повтор той же кнопки — «Уже отвечено», второго решения нет',
        replayToast?.text === 'Уже отвечено' && afterReplay.body?.state === 'unknown',
        JSON.stringify({ replayToast, allowed, afterReplay: afterReplay.body }),
      );

      // ── R-custom: «✍️ Свой ответ» на разрешение — отказ с текстом владельца ──
      const ownText = 'собери только dist, build не трогай';
      const promptsBefore = callsOf('sendMessage').length;
      press(custom2.callback_data, secondMessage.messageId);
      const prompt = await until(() =>
        callsOf('sendMessage')
          .slice(promptsBefore)
          .find((call) => call.body.reply_markup?.force_reply),
      );
      if (prompt) say(ownText, { replyTo: prompt.messageId });
      const denied = await until(() => outcome(second));
      const deniedWith = (() => {
        try {
          return JSON.parse(hooks.find((one) => one.command === second)?.output() ?? '')
            .hookSpecificOutput?.decision;
        } catch {
          return undefined;
        }
      })();
      const editedOwn = await until(() => editOf(secondMessage.messageId, '⛔ Ответ:'));
      check(
        `R-custom: «✍️ Свой ответ» → reply → хук вывел CLI deny с текстом владельца; строка «⛔ Ответ: …»`,
        Boolean(prompt) &&
          denied?.behavior === 'deny' &&
          String(deniedWith?.message ?? '').includes(ownText) &&
          Boolean(editedOwn) &&
          (editedOwn.body.reply_markup?.inline_keyboard ?? []).length === 0,
        JSON.stringify({
          prompt: prompt?.body?.text,
          decision: deniedWith,
          edit: editedOwn?.body?.text,
        }).slice(0, 900),
      );

      // ── R-subagent: вызов субагента — из его собственного файла ──────
      // Claude Code пишет вызов субагента в `<транскрипт>/subagents/agent-<id>.jsonl`;
      // в транскрипте сессии его нет. Хук ищет там первым и метит запрос субагентом.
      const subDir = join(transcriptPath.replace(/\.jsonl$/, ''), 'subagents');
      mkdirSync(subDir, { recursive: true });
      writeFileSync(
        join(subDir, `agent-${SUB_AGENT}.jsonl`),
        toolUseRecord(project, SUB_COMMAND, 'toolu_qa_tg_sub'),
        'utf8',
      );
      startHook({
        apiUrl: stand.apiUrl,
        tokenFile,
        transcriptPath,
        cwd: project,
        command: SUB_COMMAND,
        agentId: SUB_AGENT,
      });
      const subMessage = await until(() => messageOf(SUB_COMMAND), 30_000);
      const subHead = String(subMessage?.body?.text ?? '').split('\n')[0];
      check(
        'R-subagent: вызов из файла субагента дошёл до Telegram, в заголовке «· субагент»',
        Boolean(subMessage) && subHead.includes('· субагент'),
        JSON.stringify({ head: subHead, hooks: hooks.map((one) => one.output()) }).slice(0, 600),
      );
      if (subMessage)
        press(buttonOf(subMessage, '⛔ Запретить').callback_data, subMessage.messageId);
      const subDenied = await until(() => outcome(SUB_COMMAND));
      const subClosed = subMessage
        ? await until(() => editOf(subMessage.messageId, '⛔ Запрещено'))
        : undefined;
      check(
        `«⛔ Запретить» владельца решило запрос субагента: ${SUB_COMMAND} → deny, строка «⛔ Запрещено …»`,
        subDenied?.behavior === 'deny' &&
          Boolean(subClosed) &&
          (subClosed.body.reply_markup?.inline_keyboard ?? []).length === 0,
        JSON.stringify({ subDenied, edit: subClosed?.body?.text }),
      );

      // ── R-pc: ответили в окне на компьютере — сообщение закрыто за обход ──
      const pcCommand = COMMANDS[2];
      startHook({
        apiUrl: stand.apiUrl,
        tokenFile,
        transcriptPath,
        cwd: project,
        command: pcCommand,
      });
      const pcMessage = await until(() => messageOf(pcCommand), 30_000);
      // CLI записал результат вызова — значит, в окне уже ответили.
      appendFileSync(transcriptPath, toolResultRecord(project, toolUseOf(pcCommand)), 'utf8');
      const pcAt = Date.now();
      const pcClosed = pcMessage
        ? await until(() => editOf(pcMessage.messageId, '✅ Отвечено на компьютере'), 20_000)
        : undefined;
      const pcMs = Date.now() - pcAt;
      check(
        `R-pc: ответ в окне — «✅ Отвечено на компьютере» за ${Math.round(pcMs / 1000)} с (срез хука 3 с + обход 5 с), без кнопок; хук вышел без решения`,
        Boolean(pcClosed) &&
          pcMs <= 10_000 &&
          (pcClosed.body.reply_markup?.inline_keyboard ?? []).length === 0 &&
          outcome(pcCommand)?.behavior === 'нет',
        JSON.stringify({ edit: pcClosed?.body?.text, ms: pcMs, outcome: outcome(pcCommand) }),
      );

      // ── R-core: сессия ядра — хук панели молчит ──────────────────────
      const coreCommand = COMMANDS[3];
      const coreSent = callsOf('sendMessage').length;
      const coreHook = startHook({
        apiUrl: stand.apiUrl,
        tokenFile,
        transcriptPath,
        cwd: project,
        command: coreCommand,
        env: { AGENTDECK_TREE: 'qa-core-task' },
      });
      await until(() => coreHook.exited(), 5_000);
      await wait(6_000);
      const coreAsk = await api(
        `/outside/asks/${encodeURIComponent(toolUseOf(coreCommand))}/wait?ms=1000`,
      );
      check(
        'R-core: с AGENTDECK_TREE хук вышел сразу и молча — запрос не зарегистрирован, в Telegram ничего',
        coreHook.exited() &&
          coreHook.output() === '' &&
          coreAsk.body?.state === 'unknown' &&
          !callsOf('sendMessage')
            .slice(coreSent)
            .some((call) => String(call.body.text ?? '').includes(coreCommand)),
        JSON.stringify({ exited: coreHook.exited(), out: coreHook.output(), ask: coreAsk.body }),
      );

      // ── маршрута «ответить за Telegram» нет ──────────────────────────
      const local = await Promise.all(
        ['/integrations/telegram/answers/answer', '/integrations/telegram/answers/press'].map(
          (path) => api(path, { method: 'POST', body: { data: allow1.callback_data } }),
        ),
      );
      check(
        'локального маршрута, принимающего ответ, нет',
        local.every((reply) => reply.status === 404),
        local.map((reply) => reply.status).join(','),
      );

      // ── вебхук ───────────────────────────────────────────────────────
      bot.webhookUrl = 'https://hooks.example.com/bot';
      await api('/integrations/telegram/answers/restart', { method: 'POST' });
      const hooked = await until(async () => {
        const current = await view();
        return current?.status?.state === 'webhook' ? current : undefined;
      }, 10_000);
      check(
        'у бота вебхук — статус webhook, deleteWebhook не звался',
        Boolean(hooked) && callsOf('deleteWebhook').length === 0,
        JSON.stringify((await view())?.status),
      );
      bot.webhookUrl = '';

      // ── 409 ──────────────────────────────────────────────────────────
      bot.conflict = true;
      await api('/integrations/telegram/answers/restart', { method: 'POST' });
      const conflicted = await until(async () => {
        const current = await view();
        return current?.status?.state === 'conflict' ? current : undefined;
      }, 10_000);
      const polls = callsOf('getUpdates').length;
      await wait(3_000);
      check(
        '409 — статус conflict, опрос стоит без повторов',
        Boolean(conflicted) && callsOf('getUpdates').length === polls,
        JSON.stringify({
          status: (await view())?.status,
          polls,
          after: callsOf('getUpdates').length,
        }),
      );
      bot.conflict = false;

      // ── тот же бот, что у канала агента ──────────────────────────────
      const channel = join(stand.cfg, 'channels', 'telegram');
      mkdirSync(channel, { recursive: true });
      writeFileSync(join(channel, '.env'), `TELEGRAM_BOT_TOKEN=${TOKEN}\n`, 'utf8');
      const before = bot.calls.length;
      await api('/integrations/telegram/answers/restart', { method: 'POST' });
      const same = await until(async () => {
        const current = await view();
        return current?.status?.state === 'same-bot' ? current : undefined;
      }, 10_000);
      await wait(1_000);
      check(
        'бот канала агента — same-bot «для ответов из Telegram нужен отдельный бот», к боту ни одного вызова',
        same?.status?.detail === 'для ответов из Telegram нужен отдельный бот' &&
          bot.calls.length === before,
        JSON.stringify({
          status: same?.status,
          calls: bot.calls.slice(before).map((c) => c.method),
        }),
      );
      // Файл ответов по-прежнему «включено», а опроса нет: другой мост узнаёт это только по полю.
      const refused = await api('/outside/relay');
      check(
        'R-cover: при same-bot GET /outside/relay — enabled false при switchedOn true, другой мост шлёт сам',
        refused.body?.enabled === false && refused.body?.switchedOn === true,
        refused.text.slice(0, 300),
      );
      rmSync(join(channel, '.env'), { force: true });

      // ── подключение по /start ────────────────────────────────────────
      // Опрос ответов стоит (same-bot выше), окно слушает бота карточки само.
      const card = await api('/integrations/telegram', {
        method: 'PUT',
        body: {
          settings: { enabled: false, chatId: '', events: ['runError', 'question'] },
          token: NOTIFY_TOKEN,
        },
      });
      check('токен бота карточки сохранён', card.status === 200, card.text.slice(0, 300));
      const opened = await api('/integrations/telegram/connect', { method: 'POST', body: {} });
      const code = /^https:\/\/t\.me\/qa_answers_bot\?start=([A-Za-z0-9_-]{16})$/.exec(
        opened.body?.link ?? '',
      )?.[1];
      check(
        'окно подключения: ждём /start, ссылка на бота с кодом окна',
        opened.body?.state === 'waiting' && Boolean(code),
        JSON.stringify(opened.body),
      );
      say(`/start ${code}`, { from: STRANGER, chat: -100500, type: 'group', token: NOTIFY_TOKEN });
      // Посторонний в личном чате без кода окна: окно не занято.
      say('/start', { from: STRANGER, token: NOTIFY_TOKEN });
      say('/start wrongcode', { from: STRANGER, token: NOTIFY_TOKEN });
      await wait(2_000);
      check(
        '/start из группы и /start без кода окна — не кандидат',
        (await api('/integrations/telegram/connect')).body?.state === 'waiting',
      );
      say(`/start ${code}`, { from: CONNECTED, token: NOTIFY_TOKEN });
      const candidate = await until(async () => {
        const current = (await api('/integrations/telegram/connect')).body;
        return current?.state === 'candidate' ? current : undefined;
      }, 15_000);
      const settingsBefore = (await api('/settings')).body?.integrations?.telegram;
      check(
        'личный /start — кандидат с id; настройки до подтверждения не тронуты',
        candidate?.candidate?.id === String(CONNECTED) && settingsBefore?.chatId === '',
        JSON.stringify({ candidate, settingsBefore }),
      );
      const confirmed = await api('/integrations/telegram/connect/confirm', {
        method: 'POST',
        body: {},
      });
      const telegramAfter = (await api('/settings')).body?.integrations?.telegram;
      const answersAfter = await view();
      // Уведомление о вопросе ядра приходит в этот же чат — приветствие ищется по тексту.
      const greeting = await until(() =>
        callsOf('sendMessage').find(
          (call) =>
            call.body.chat_id === String(CONNECTED) &&
            String(call.body.text ?? '').startsWith('✅ Подключено'),
        ),
      );
      // Разобранный окном /start подтверждён: ни один бот не отвечает на него второй раз.
      await wait(2_000);
      const twice = callsOf('sendMessage').filter(
        (call) =>
          call.body.chat_id === String(CONNECTED) &&
          String(call.body.text ?? '').includes('Уже подключено'),
      );
      check(
        'подтверждение: чат уведомлений и владелец ответов записаны, оба включены, бот поздоровался',
        confirmed.status === 200 &&
          telegramAfter?.chatId === String(CONNECTED) &&
          telegramAfter?.enabled === true &&
          answersAfter?.settings?.ownerId === String(CONNECTED) &&
          answersAfter?.settings?.enabled === true &&
          String(greeting?.body?.text ?? '').startsWith('✅ Подключено к AgentDeck') &&
          twice.length === 0,
        JSON.stringify({
          confirmed: confirmed.body,
          telegramAfter,
          answers: answersAfter?.settings,
        }),
      );

      // ── вопрос ядра без привязки — только уведомлением ───────────────
      // Задача ядра с открытым вопросом ждала с запуска: до подтверждения у карточки не было ни
      // токена, ни события «вопрос». Чат здесь ядру не привязан (`telegram.owner` не задан), поэтому
      // сообщение без кнопок, и опрос ответов своего сообщения с кнопками о нём не шлёт. Кнопки
      // после привязки (этап 12, D29) — `check-telegram-core.mjs`.
      const coreNotice = await until(
        () =>
          callsOf('sendMessage').find((call) =>
            String(call.body.text ?? '').includes('Ядро ждёт ответа'),
          ),
        30_000,
      );
      const coreButtons = callsOf('sendMessage').filter(
        (call) => call.body.reply_markup && String(call.body.text ?? '').includes(CORE_TITLE),
      );
      check(
        'вопрос ядра без привязки — уведомление «Ядро ждёт ответа» с заголовком задачи и ссылкой, без кнопок',
        coreNotice?.body?.chat_id === String(CONNECTED) &&
          String(coreNotice?.body?.text ?? '').includes(CORE_TITLE) &&
          String(coreNotice?.body?.text ?? '').includes('/core?id=') &&
          !coreNotice?.body?.reply_markup &&
          coreButtons.length === 0,
        JSON.stringify({
          notice: coreNotice?.body,
          withButtons: coreButtons.map((call) => call.body.text),
        }).slice(0, 900),
      );

      // ── команды владельца ────────────────────────────────────────────
      const polling = await until(async () => {
        const current = await view();
        return current?.status?.state === 'polling' ? current : undefined;
      }, 10_000);
      check('после подтверждения опрос ответов слушает', Boolean(polling), JSON.stringify(polling));
      check(
        'меню команд бот получил: /status, /waiting, /task, /clear, /help',
        callsOf('setMyCommands').some(
          (call) =>
            (call.body.commands ?? []).map((one) => one.command).join(',') ===
            'status,waiting,task,clear,help',
        ),
      );
      const toStranger = () =>
        callsOf('sendMessage').filter((call) => call.body.chat_id === String(STRANGER));
      say('/status', { from: STRANGER });
      say('/status', { from: CONNECTED });
      const status = await until(() =>
        callsOf('sendMessage').find(
          (call) =>
            call.body.chat_id === String(CONNECTED) &&
            String(call.body.text ?? '').startsWith('⚙️ Работают:'),
        ),
      );
      check(
        '/status владельца — «Работают… Ждут тебя…»; чужой /status — тишина',
        String(status?.body?.text ?? '').includes('⏳ Ждут тебя:') && toStranger().length === 0,
        JSON.stringify({ status: status?.body?.text, stranger: toStranger().length }),
      );

      // ── /clear ───────────────────────────────────────────────────────
      say('/clear', { from: CONNECTED });
      const cleared = await until(() =>
        callsOf('sendMessage').find(
          (call) =>
            call.body.chat_id === String(CONNECTED) &&
            String(call.body.text ?? '').startsWith('🧹 Убрал'),
        ),
      );
      const batch = callsOf('deleteMessages').at(-1);
      check(
        '/clear владельца — сообщения бота и команды удалены пачкой, ответ «🧹 Убрал N»',
        Boolean(cleared) &&
          batch?.body?.chat_id === String(CONNECTED) &&
          (batch?.body?.message_ids ?? []).length > 0,
        JSON.stringify({ reply: cleared?.body?.text, batch: batch?.body }),
      );

      // ── токен нигде ──────────────────────────────────────────────────
      const secret = TOKEN.split(':')[1];
      const notifySecret = NOTIFY_TOKEN.split(':')[1];
      const leakedFiles = filesUnder(stand.root, [stand.bin]).filter((file) => {
        try {
          const text = readFileSync(file, 'utf8');
          return text.includes(secret) || text.includes(notifySecret);
        } catch {
          return false;
        }
      });
      check(
        'токена нет ни в журнале панели, ни в ответах API, ни в файлах дома',
        !stand.log().includes(secret) &&
          responses.every((body) => !body.includes(secret)) &&
          // Файл канала агента стёрт выше; иначе он был бы единственным законным.
          leakedFiles.length === 0,
        JSON.stringify({
          log: stand.log().includes(secret),
          responses: responses.filter((body) => body.includes(secret)).length,
          files: leakedFiles,
        }),
      );
    },
  );
} finally {
  // Хук без решения ждал бы до своего предела (50 мин) — снимаем всех, кто ещё жив.
  for (const hook of hooks) if (!hook.exited()) hook.child.kill();
  tg.close();
}
