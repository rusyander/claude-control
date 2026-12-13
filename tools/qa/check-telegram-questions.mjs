/**
 * Вопрос сессии вне панели (терминал, VS Code) с НЕСКОЛЬКИМИ вопросами в одном вызове
 * `AskUserQuestion` — весь путь через Telegram на одноразовой панели: настоящий хук
 * `outside-relay-hook.mjs` (строка JSON во входе, как его запускает Claude Code) → пересылка →
 * сводка → опрос бота → сообщение владельцу → нажатия → решение хука, то есть CLI.
 * Подменены только края: сам Claude Code (транскрипт + запуск хука) и сервер Telegram
 * (заглушка `telegram-bot-stub.mjs` по `AGENTDECK_TELEGRAM_API`).
 *
 * Живой случай 18.11: два вопроса в одном вызове, в Telegram пришёл один, ответ с телефона
 * не закрыл окно. Ожидается:
 *   - Q-all: первое же сообщение показывает ВСЕ вопросы вызова (каждый своей строкой), кнопки —
 *     у текущего, со счётчиком «1/2»;
 *   - Q-two: ответ на первый (кнопка варианта) — то же сообщение показывает второй со своими
 *     кнопками (множественный выбор: ☐/☑ и «✅ Готово»); после «Готово» хук отдал CLI allow, в
 *     `updatedInput.answers` — ответы на ОБА вопроса, вопросы вызова не тронуты;
 *   - Q-multi: «✅ Готово» без выбора — подсказка «Сначала выберите…», решения нет;
 *   - Q-custom: «✍️ Свой ответ» на втором вопросе — текст владельца ответом на этот вопрос;
 *   - Q-pc: ответ в окне на компьютере, пока телефон ответил только на первый, — сообщение
 *     «✅ Отвечено на компьютере», без кнопок; хук вышел без решения.
 *
 * Запуск: node tools/qa/check-telegram-questions.mjs
 */
import { spawn } from 'node:child_process';
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { REPO, runOnStand, wait } from './throwaway-stand.mjs';
import { startBotStub } from './telegram-bot-stub.mjs';

const OWNER = 434343;
const TOKEN = '7000011:QA_questions_token_secret_ABCDEFGH';
const SESSION = '5e551000-0000-4000-8000-0000000000b8';
const RELAY_HOOK = join(REPO, 'apps/server/src/domains/chat/outside-relay/outside-relay-hook.mjs');

/** Вызов `AskUserQuestion` из двух вопросов: обычный и с множественным выбором. */
function askInput(tag) {
  return {
    questions: [
      {
        question: `Какую базу взять (${tag})?`,
        header: 'База',
        multiSelect: false,
        options: [
          { label: 'Postgres', description: 'как в проде' },
          { label: 'SQLite', description: 'без сервера' },
        ],
      },
      {
        question: `Какие проверки прогнать (${tag})?`,
        header: 'Проверки',
        multiSelect: true,
        options: [{ label: 'lint' }, { label: 'unit' }, { label: 'e2e' }],
      },
    ],
  };
}

const CALLS = {
  two: { id: 'toolu_qa_tq_two', input: askInput('A') },
  custom: { id: 'toolu_qa_tq_custom', input: askInput('B') },
  pc: { id: 'toolu_qa_tq_pc', input: askInput('C') },
};

function record(cwd, type, content, uuid) {
  return (
    JSON.stringify({
      sessionId: SESSION,
      cwd,
      version: '2.1.330',
      entrypoint: 'claude-vscode',
      type,
      uuid,
      timestamp: new Date().toISOString(),
      message: {
        role: type,
        ...(type === 'assistant' ? { stop_reason: 'tool_use' } : {}),
        content,
      },
    }) + '\n'
  );
}

const useRecord = (cwd, call) =>
  record(
    cwd,
    'assistant',
    [{ type: 'tool_use', id: call.id, name: 'AskUserQuestion', input: call.input }],
    `a-${call.id}`,
  );
const resultRecord = (cwd, call) =>
  record(
    cwd,
    'user',
    [{ type: 'tool_result', tool_use_id: call.id, content: 'answered in window' }],
    `r-${call.id}`,
  );

const hooks = [];

/** Хук, как его запускает Claude Code на `PermissionRequest` для `AskUserQuestion`. */
function startHook({ apiUrl, tokenFile, transcriptPath, cwd, call }) {
  const env = { ...process.env };
  delete env.AGENTDECK_TREE;
  const child = spawn(process.execPath, [RELAY_HOOK, '--url', apiUrl, '--token-file', tokenFile], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env,
  });
  let out = '';
  child.stdout.on('data', (chunk) => (out += chunk));
  child.stdin.end(
    JSON.stringify({
      hook_event_name: 'PermissionRequest',
      session_id: SESSION,
      transcript_path: transcriptPath,
      cwd,
      permission_mode: 'default',
      tool_name: 'AskUserQuestion',
      tool_input: call.input,
    }),
  );
  const hook = {
    call,
    child,
    exited: () => child.exitCode !== null,
    output: () => out,
    decision: () => {
      try {
        return JSON.parse(out).hookSpecificOutput?.decision;
      } catch {
        return undefined;
      }
    },
  };
  hooks.push(hook);
  return hook;
}

const tgStub = await startBotStub({
  botId: 7000011,
  username: 'qa_questions_bot',
  tokens: [TOKEN],
  owner: OWNER,
});
const { callsOf, say, press } = tgStub;

async function until(probe, ms = 20_000, step = 200) {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await probe();
    if (value || Date.now() > deadline) return value;
    await wait(step);
  }
}

try {
  await runOnStand(
    {
      label: 'tg-questions',
      web: false,
      env: {
        AGENTDECK_TELEGRAM_API: tgStub.url,
        AGENTDECK_TELEGRAM_SEND_GRACE_MS: '0',
      },
      seed: ({ root, cfg }) => {
        const project = join(root, 'qa-tq-app');
        mkdirSync(project, { recursive: true });
        const dir = join(cfg, 'projects', project.replace(/[^a-zA-Z0-9]/g, '-'));
        mkdirSync(dir, { recursive: true });
        writeFileSync(
          join(dir, `${SESSION}.jsonl`),
          record(project, 'user', 'подбери окружение', 'u1'),
          'utf8',
        );
      },
    },
    async (stand, check) => {
      const project = join(stand.root, 'qa-tq-app');
      const transcriptPath = join(
        stand.cfg,
        'projects',
        project.replace(/[^a-zA-Z0-9]/g, '-'),
        `${SESSION}.jsonl`,
      );
      const tokenFile = join(stand.home, '.agentdeck', 'api-token');
      const api = (path, init) => stand.api(path, init);

      const cardOn = await api('/integrations/telegram', {
        method: 'PUT',
        body: { settings: { enabled: true, chatId: String(OWNER), events: ['runError'] } },
      });
      const saved = await api('/integrations/telegram/answers', {
        method: 'PUT',
        body: { enabled: true, afterMinutes: 3, ownerId: String(OWNER), token: TOKEN },
      });
      const polling = await until(async () => {
        const view = (await api('/integrations/telegram/answers')).body;
        return view?.status?.state === 'polling' ? view : undefined;
      }, 10_000);
      const relay = await api('/outside/relay', { method: 'PATCH', body: { enabled: true } });
      check(
        'настройка: карточка, ответы из Telegram (опрос идёт), пересылка сессий вне панели',
        cardOn.status === 200 &&
          saved.status === 200 &&
          Boolean(polling) &&
          relay.body?.enabled === true,
        JSON.stringify({ card: cardOn.status, saved: saved.text.slice(0, 200), relay: relay.text }),
      );

      const buttonsOf = (body) => (body?.reply_markup?.inline_keyboard ?? []).flat();
      const labelsOf = (body) => buttonsOf(body).map((one) => one.text);
      const buttonOf = (body, test) =>
        buttonsOf(body).find((one) =>
          typeof test === 'string' ? one.text === test : test(one.text),
        );
      /** Сообщение вызова: первое отправленное с его меткой и кнопками. */
      const messageOf = (tag) =>
        callsOf('sendMessage').find(
          (call) =>
            call.body.reply_markup?.inline_keyboard &&
            String(call.body.text ?? '').includes(`(${tag})`),
        );
      /** Последний вид сообщения: последняя правка или само сообщение. */
      const latest = (sent) => {
        const edits = callsOf('editMessageText').filter(
          (call) => call.body.message_id === sent.messageId,
        );
        return edits.at(-1)?.body ?? sent.body;
      };
      const toasts = () => callsOf('answerCallbackQuery').map((call) => call.body);
      const toastOf = (id) => until(() => toasts().find((one) => one.callback_query_id === id));
      const hookOf = (call) => hooks.find((one) => one.call === call);
      const open = { apiUrl: stand.apiUrl, tokenFile, transcriptPath, cwd: project };

      // ── Q-all / Q-two: два вопроса, ответы на оба доходят до CLI ─────────
      appendFileSync(transcriptPath, useRecord(project, CALLS.two), 'utf8');
      startHook({ ...open, call: CALLS.two });
      const sentTwo = await until(() => messageOf('A'), 30_000);
      check(
        'сообщение с кнопками ушло владельцу',
        Boolean(sentTwo) && sentTwo.body.chat_id === String(OWNER),
        JSON.stringify(callsOf('sendMessage').map((call) => call.body.text)).slice(0, 600),
      );
      if (!sentTwo) return;
      const firstText = String(sentTwo.body.text ?? '');
      check(
        'Q-all: первое сообщение показывает оба вопроса вызова, у текущего счётчик «1/2» и его варианты кнопками',
        firstText.includes('Какую базу взять (A)?') &&
          firstText.includes('Какие проверки прогнать (A)?') &&
          firstText.includes('1/2') &&
          labelsOf(sentTwo.body).join('|') === '1. Postgres|2. SQLite|✍️ Свой ответ',
        JSON.stringify({ text: firstText, buttons: labelsOf(sentTwo.body) }),
      );
      const sqlite = buttonOf(sentTwo.body, '2. SQLite');
      const pickedFirst = press(sqlite.callback_data, sentTwo.messageId);
      await toastOf(pickedFirst);
      const stepTwo = await until(() => {
        const view = latest(sentTwo);
        return labelsOf(view).some((label) => label.includes('☐ 1. lint')) ? view : undefined;
      });
      check(
        'Q-two: после ответа на первый то же сообщение показывает второй вопрос «2/2» с ☐-вариантами и «✅ Готово»',
        Boolean(stepTwo) &&
          String(stepTwo.text).includes('2/2') &&
          String(stepTwo.text).includes('Какие проверки прогнать (A)?') &&
          labelsOf(stepTwo).join('|') === '☐ 1. lint|☐ 2. unit|☐ 3. e2e|✅ Готово|✍️ Свой ответ',
        JSON.stringify({ edit: stepTwo?.text, buttons: labelsOf(stepTwo ?? {}) }),
      );
      if (!stepTwo) return;
      check('хук ещё ждёт: ответ дан не на все вопросы', !hookOf(CALLS.two).exited());

      // ── Q-multi: «Готово» без выбора — подсказка, не решение ─────────────
      const emptyDone = press(buttonOf(stepTwo, '✅ Готово').callback_data, sentTwo.messageId);
      const emptyToast = await toastOf(emptyDone);
      check(
        'Q-multi: «✅ Готово» без выбора — «Сначала выберите хотя бы один вариант», хук ждёт',
        emptyToast?.text === 'Сначала выберите хотя бы один вариант' && !hookOf(CALLS.two).exited(),
        JSON.stringify(emptyToast),
      );
      for (const label of ['☐ 1. lint', '☐ 3. e2e']) {
        const id = press(buttonOf(latest(sentTwo), label).callback_data, sentTwo.messageId);
        await toastOf(id);
      }
      const ticked = latest(sentTwo);
      check(
        'Q-multi: отмеченные варианты — ☑ в кнопках',
        labelsOf(ticked).includes('☑ 1. lint') &&
          labelsOf(ticked).includes('☑ 3. e2e') &&
          labelsOf(ticked).includes('☐ 2. unit'),
        JSON.stringify(labelsOf(ticked)),
      );
      press(buttonOf(ticked, '✅ Готово').callback_data, sentTwo.messageId);
      const doneTwo = await until(() =>
        hookOf(CALLS.two).exited() ? hookOf(CALLS.two) : undefined,
      );
      const decisionTwo = doneTwo?.decision();
      check(
        'Q-two: хук отдал CLI allow, в updatedInput.answers — ответы на ОБА вопроса, вопросы вызова целы',
        decisionTwo?.behavior === 'allow' &&
          JSON.stringify(decisionTwo.updatedInput?.answers) ===
            JSON.stringify({
              'Какую базу взять (A)?': 'SQLite',
              'Какие проверки прогнать (A)?': 'lint, e2e',
            }) &&
          JSON.stringify(decisionTwo.updatedInput?.questions) ===
            JSON.stringify(CALLS.two.input.questions),
        hookOf(CALLS.two).output().slice(0, 600),
      );
      const closedTwo = await until(() => {
        const view = latest(sentTwo);
        return String(view.text).includes('✅ Ответ:') ? view : undefined;
      });
      check(
        'сообщение свёрнуто в итог с обоими ответами, без кнопок',
        Boolean(closedTwo) &&
          String(closedTwo.text).includes('SQLite') &&
          String(closedTwo.text).includes('lint, e2e') &&
          labelsOf(closedTwo).length === 0,
        JSON.stringify(closedTwo?.text),
      );

      // ── Q-custom: «Свой ответ» на втором вопросе ─────────────────────────
      appendFileSync(transcriptPath, useRecord(project, CALLS.custom), 'utf8');
      startHook({ ...open, call: CALLS.custom });
      const sentCustom = await until(() => messageOf('B'), 30_000);
      if (sentCustom) {
        const pg = press(
          buttonOf(sentCustom.body, '1. Postgres').callback_data,
          sentCustom.messageId,
        );
        await toastOf(pg);
        const second = await until(() => {
          const view = latest(sentCustom);
          return String(view.text).includes('2/2') ? view : undefined;
        });
        const promptsBefore = callsOf('sendMessage').length;
        if (second) press(buttonOf(second, '✍️ Свой ответ').callback_data, sentCustom.messageId);
        const prompt = await until(() =>
          callsOf('sendMessage')
            .slice(promptsBefore)
            .find((call) => call.body.reply_markup?.force_reply),
        );
        if (prompt) say('только unit, остальное потом', { replyTo: prompt.messageId });
      }
      const doneCustom = await until(() =>
        hookOf(CALLS.custom)?.exited() ? hookOf(CALLS.custom) : undefined,
      );
      check(
        'Q-custom: «✍️ Свой ответ» на втором вопросе — текст владельца ответом на него, первый — кнопкой',
        JSON.stringify(doneCustom?.decision()?.updatedInput?.answers) ===
          JSON.stringify({
            'Какую базу взять (B)?': 'Postgres',
            'Какие проверки прогнать (B)?': 'только unit, остальное потом',
          }),
        (hookOf(CALLS.custom)?.output() ?? 'нет хука').slice(0, 600),
      );

      // ── Q-pc: окно на компьютере выигрывает посреди ответов с телефона ──
      appendFileSync(transcriptPath, useRecord(project, CALLS.pc), 'utf8');
      startHook({ ...open, call: CALLS.pc });
      const sentPc = await until(() => messageOf('C'), 30_000);
      if (sentPc) {
        const id = press(buttonOf(sentPc.body, '1. Postgres').callback_data, sentPc.messageId);
        await toastOf(id);
        await until(() => String(latest(sentPc).text).includes('2/2'));
      }
      appendFileSync(transcriptPath, resultRecord(project, CALLS.pc), 'utf8');
      const pcAt = Date.now();
      const pcClosed = sentPc
        ? await until(() => {
            const view = latest(sentPc);
            return String(view.text).includes('✅ Отвечено на компьютере') ? view : undefined;
          }, 20_000)
        : undefined;
      const pcMs = Date.now() - pcAt;
      const pcHook = await until(() => (hookOf(CALLS.pc).exited() ? hookOf(CALLS.pc) : undefined));
      check(
        `Q-pc: ответ в окне посреди ответов с телефона — «✅ Отвечено на компьютере» за ${Math.round(pcMs / 1000)} с, без кнопок; хук вышел без решения`,
        Boolean(pcClosed) &&
          labelsOf(pcClosed).length === 0 &&
          Boolean(pcHook) &&
          pcHook.output() === '',
        JSON.stringify({ edit: pcClosed?.text, out: hookOf(CALLS.pc).output() }).slice(0, 600),
      );
    },
  );
} finally {
  for (const hook of hooks) if (!hook.exited()) hook.child.kill();
  await tgStub.close();
}
