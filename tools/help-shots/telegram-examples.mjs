/**
 * Кадры «Как это выглядит в Telegram» для справки «Интеграции» и карточки
 * Telegram: три НАСТОЯЩИХ сообщения панели, снятые с заглушки Bot API.
 *
 * Путь тот же, что у человека: одноразовая панель (свой дом, свой PATH),
 * карточка Telegram и ответы с кнопками включены, пересылка сессий вне панели
 * включена; НАСТОЯЩИЙ хук `outside-relay-hook.mjs` получает строку JSON, как от
 * Claude Code, а транскрипт сессии лежит в доме стенда, как его пишет CLI.
 * Подменены только края: Claude Code (транскрипт + запуск хука) и сервер
 * Telegram (`AGENTDECK_TELEGRAM_API`). Текст и кнопки — из настоящего compose.
 *
 *   01-question   — вопрос AskUserQuestion из сессии в VS Code: варианты кнопками;
 *   02-permission — запрос разрешения Bash: ✅ / ⛔ / «✍️ Свой ответ»;
 *   03-turn-end   — конец хода сессии вне панели вопросом: «⏳ Агент ждёт вас».
 *
 * Каждое тело `sendMessage` (HTML-текст и `inline_keyboard`) рисуется в простом
 * пузыре «как в Telegram» и снимается kit-ом стороной `phone`: тема панели на
 * чужое приложение не действует, поэтому вариантов два — `ru` и `en`. Тексты
 * Telegram — строки сервера, только русские: в `.en` тот же русский пузырь, а
 * английская подпись справки говорит это прямо.
 *
 * Запуск: node tools/help-shots/telegram-examples.mjs
 */
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { REPO, runOnStand, wait } from '../qa/throwaway-stand.mjs';
import { startBotStub } from '../qa/telegram-bot-stub.mjs';
import { openScenario } from './kit.mjs';

const OWNER = 424242;
const ANSWERS_TOKEN = '7000011:EXAMPLES_answers_token_ABCDEFGH';
const NOTIFY_TOKEN = '7000012:EXAMPLES_notify_token_ABCDEFGH';
const RELAY_HOOK = join(REPO, 'apps/server/src/domains/chat/outside-relay/outside-relay-hook.mjs');
const SESSIONS = {
  question: '5e551000-0000-4000-8000-0000000000e1',
  permission: '5e551000-0000-4000-8000-0000000000e2',
  turn: '5e551000-0000-4000-8000-0000000000e3',
};
const QUESTION = {
  questions: [
    {
      question: 'Какую базу взять для отчётов?',
      header: 'База',
      multiSelect: false,
      options: [
        { label: 'PostgreSQL', description: 'уже стоит в проекте' },
        { label: 'ClickHouse', description: 'быстрее на больших выборках' },
      ],
    },
  ],
};
const COMMAND = 'pnpm db:migrate --env dev';
const TURN_END =
  'Миграция готова и проверена на копии базы.\n\nПрименить её к базе разработки сейчас или после ревью?';

/** Транскрипт сессии вне панели, как его пишет CLI (VS Code): просьба и ответ агента. */
function transcript(sessionId, cwd, at, assistant) {
  const base = { sessionId, cwd, version: '2.1.295', entrypoint: 'claude-vscode' };
  return (
    [
      {
        ...base,
        type: 'user',
        uuid: `${sessionId}-u`,
        timestamp: at,
        message: { role: 'user', content: 'подготовь отчёты по заказам' },
      },
      { ...base, type: 'assistant', uuid: `${sessionId}-a`, timestamp: at, message: assistant },
    ]
      .map((record) => JSON.stringify(record))
      .join('\n') + '\n'
  );
}

const toolUse = (id, name, input) => ({
  role: 'assistant',
  stop_reason: 'tool_use',
  content: [{ type: 'tool_use', id, name, input }],
});

/** Хук так, как его запускает Claude Code: строка JSON во вход; AGENTDECK_TREE снят — это не ядро. */
function runHook({ apiUrl, tokenFile, input }) {
  const env = { ...process.env };
  delete env.AGENTDECK_TREE;
  const child = spawn(process.execPath, [RELAY_HOOK, '--url', apiUrl, '--token-file', tokenFile], {
    stdio: ['pipe', 'ignore', 'ignore'],
    env,
  });
  child.stdin.end(JSON.stringify(input));
  return child;
}

const escapeHtml = (text) =>
  String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** Пузырь «как в Telegram»: HTML-текст сообщения как есть (подмножество Telegram) и кнопки рядами. */
function bubblePage(body, bot) {
  const rows = (body.reply_markup?.inline_keyboard ?? [])
    .map(
      (row) =>
        `<div class="row">${row.map((button) => `<span class="button">${escapeHtml(button.text)}</span>`).join('')}</div>`,
    )
    .join('');
  return `<!doctype html><html lang="ru"><head><meta charset="utf-8"><style>
  body { margin: 0; background: #ffffff; font-family: "Segoe UI", Roboto, Arial, sans-serif; }
  .tg { width: 440px; background: #dbe5d0; padding: 0 0 14px; }
  .head { display: flex; align-items: center; gap: 10px; padding: 10px 14px; background: #ffffff; border-bottom: 1px solid #e3e3e3; }
  .avatar { width: 34px; height: 34px; border-radius: 999px; background: #5aa0e6; color: #fff; display: flex; align-items: center; justify-content: center; font-weight: 600; }
  .name { font-size: 15px; font-weight: 600; color: #111; }
  .sub { font-size: 12px; color: #7b8a96; }
  .msg { margin: 14px 14px 0; max-width: 400px; }
  .bubble { background: #ffffff; border-radius: 12px; padding: 8px 12px 6px; box-shadow: 0 1px 1px rgba(0,0,0,0.12); font-size: 14.5px; line-height: 1.38; color: #111; white-space: pre-wrap; word-wrap: break-word; }
  .bubble a { color: #2a7bd1; text-decoration: none; }
  .bubble code { font-family: Consolas, monospace; font-size: 13px; }
  .time { text-align: right; font-size: 11px; color: #9aa7b1; margin-top: 2px; }
  .row { display: flex; gap: 4px; margin-top: 4px; }
  .button { flex: 1; text-align: center; background: rgba(78, 104, 66, 0.55); color: #ffffff; border-radius: 8px; padding: 8px 6px; font-size: 13.5px; font-weight: 500; }
</style></head><body><div class="tg">
  <div class="head"><div class="avatar">D</div><div><div class="name">${escapeHtml(bot)}</div><div class="sub">бот</div></div></div>
  <div class="msg"><div class="bubble">${body.text}<div class="time">12:04</div></div>${rows}</div>
</div></body></html>`;
}

const tgStub = await startBotStub({
  botId: 7000011,
  username: 'deck_answers_bot',
  tokens: [ANSWERS_TOKEN, NOTIFY_TOKEN],
  owner: OWNER,
});
const { callsOf } = tgStub;
const captured = {};
const children = [];

async function until(probe, ms = 30_000, step = 200) {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await probe();
    if (value || Date.now() > deadline) return value;
    await wait(step);
  }
}

/** Снять три пузыря в обоих языках; зовётся внутри сценария — стенд по его концу завершает процесс. */
async function shootFrames(check) {
  const frames = [
    ['01-question', captured.question],
    ['02-permission', captured.permission],
    ['03-turn-end', captured.turn],
  ];
  if (frames.some(([, call]) => !call)) {
    check('все три сообщения пойманы — кадры сняты', false);
    return;
  }
  const browser = await chromium.launch();
  try {
    for (const lang of ['ru', 'en']) {
      const scenario = openScenario('integrations', 'telegram-examples', lang, 'light');
      const page = await browser.newPage({ viewport: { width: 480, height: 900 } });
      for (const [id, call] of frames) {
        await page.setContent(bubblePage(call.body, 'Deck · ответы'), { waitUntil: 'load' });
        await scenario.shot(page, id, { side: 'phone', clip: '.tg', padding: 0 });
      }
      await page.close();
      scenario.finish();
    }
    check('кадры сняты: 3 × (ru, en)', true);
  } finally {
    await browser.close();
  }
}

try {
  await runOnStand(
    {
      label: 'tg-examples',
      web: false,
      env: {
        AGENTDECK_TELEGRAM_API: `http://127.0.0.1:${tgStub.port}`,
        AGENTDECK_TELEGRAM_SEND_GRACE_MS: '0',
      },
      seed: ({ root, cfg }) => {
        const project = join(root, 'shop');
        mkdirSync(project, { recursive: true });
        const dir = join(cfg, 'projects', project.replace(/[^a-zA-Z0-9]/g, '-'));
        mkdirSync(dir, { recursive: true });
        const at = new Date(Date.now() - 30_000).toISOString();
        writeFileSync(
          join(dir, `${SESSIONS.question}.jsonl`),
          transcript(
            SESSIONS.question,
            project,
            at,
            toolUse('toolu_ex_q', 'AskUserQuestion', QUESTION),
          ),
        );
        writeFileSync(
          join(dir, `${SESSIONS.permission}.jsonl`),
          transcript(
            SESSIONS.permission,
            project,
            at,
            toolUse('toolu_ex_p', 'Bash', { command: COMMAND }),
          ),
        );
        writeFileSync(
          join(dir, `${SESSIONS.turn}.jsonl`),
          transcript(SESSIONS.turn, project, at, {
            role: 'assistant',
            stop_reason: 'end_turn',
            content: [{ type: 'text', text: TURN_END }],
          }),
        );
      },
    },
    async (stand, check) => {
      const project = join(stand.root, 'shop');
      const dir = join(stand.cfg, 'projects', project.replace(/[^a-zA-Z0-9]/g, '-'));
      const tokenFile = join(stand.home, '.agentdeck', 'api-token');
      const card = await stand.api('/integrations/telegram', {
        method: 'PUT',
        body: {
          settings: { enabled: true, chatId: String(OWNER), events: ['runError'] },
          token: NOTIFY_TOKEN,
        },
      });
      check('карточка Telegram включена', card.status === 200, card.text.slice(0, 300));
      // Порог «Агент ждёт тебя» 3 мин: вопросы сессий вне панели всё равно уходят сразу.
      const answers = await stand.api('/integrations/telegram/answers', {
        method: 'PUT',
        body: { enabled: true, afterMinutes: 3, ownerId: String(OWNER), token: ANSWERS_TOKEN },
      });
      check('ответы с кнопками включены', answers.status === 200, answers.text.slice(0, 300));
      const polling = await until(async () => {
        const view = (await stand.api('/integrations/telegram/answers')).body;
        return view?.status?.state === 'polling';
      }, 15_000);
      check('опрос бота идёт', Boolean(polling));
      const relay = await stand.api('/outside/relay', { method: 'PATCH', body: { enabled: true } });
      check(
        'пересылка сессий вне панели включена',
        relay.body?.installed === true,
        relay.text.slice(0, 300),
      );

      const permissionInput = (sessionId, name, input) => ({
        hook_event_name: 'PermissionRequest',
        session_id: sessionId,
        transcript_path: join(dir, `${sessionId}.jsonl`),
        cwd: project,
        tool_name: name,
        tool_input: input,
      });
      children.push(
        runHook({
          apiUrl: stand.apiUrl,
          tokenFile,
          input: permissionInput(SESSIONS.question, 'AskUserQuestion', QUESTION),
        }),
      );
      captured.question = await until(() =>
        callsOf('sendMessage').find((call) => call.body.text?.includes('Какую базу взять')),
      );
      check('вопрос ушёл сразу, своим сообщением, с вариантами', Boolean(captured.question));
      children.push(
        runHook({
          apiUrl: stand.apiUrl,
          tokenFile,
          input: permissionInput(SESSIONS.permission, 'Bash', { command: COMMAND }),
        }),
      );
      captured.permission = await until(() =>
        callsOf('sendMessage').find((call) => call.body.text?.includes('db:migrate')),
      );
      const permissionButtons = (captured.permission?.body.reply_markup?.inline_keyboard ?? [])
        .flat()
        .map((button) => button.text);
      check(
        'разрешение ушло своим сообщением: ✅, ⛔ и «✍️ Свой ответ»',
        permissionButtons.some((text) => text.includes('✍️')),
        JSON.stringify(permissionButtons),
      );
      children.push(
        runHook({
          apiUrl: stand.apiUrl,
          tokenFile,
          input: { hook_event_name: 'Stop', session_id: SESSIONS.turn, cwd: project },
        }),
      );
      captured.turn = await until(() =>
        callsOf('sendMessage').find((call) => call.body.text?.includes('базе разработки')),
      );
      check(
        'конец короткого хода вопросом — «Агент ждёт вас»',
        Boolean(captured.turn?.body.text?.includes('Агент ждёт вас')),
        JSON.stringify(
          callsOf('sendMessage')
            .map((call) => call.body.text)
            .slice(-3),
        ),
      );
      await shootFrames(check);
    },
  );
} finally {
  for (const child of children) child.kill();
  await tgStub.close();
}
