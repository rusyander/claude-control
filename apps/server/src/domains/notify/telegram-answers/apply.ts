import type { InboxQuestion } from '@agentdeck/contracts/chat-inbox';
import { cutHead } from './cut.ts';
import type { ChatFile } from './replies.ts';
import type { AskTarget, ApplyOutcome, ChatRoute } from './telegram-answers.types.ts';

/**
 * Ответ из Telegram уходит ТЕМ ЖЕ маршрутом панели, что и нажатие в окне или на
 * телефоне, — запросом внутри процесса (`app.inject`). Своего пути к брокеру
 * прав нет намеренно: все проверки маршрута (истёкший запрос, ворота ветки,
 * группа на паузе, очередь занятого разговора) работают и здесь, и второй путь
 * не разойдётся с первым.
 */

export interface InjectRequest {
  method: 'POST' | 'GET';
  url: string;
  payload?: Record<string, unknown>;
}
export interface InjectReply {
  statusCode: number;
  body: string;
}
export type Inject = (request: InjectRequest) => Promise<InjectReply>;

export type Answer =
  | {
      kind: 'decision';
      behavior: 'allow' | 'deny';
      /** Свой ответ владельца вместо разрешения (только право хука): отказ с этим текстом. */
      message?: string;
    }
  | {
      kind: 'questions';
      questions: readonly InboxQuestion[];
      picks: readonly string[][];
      /** Картинки из ответа владельца; уходят только в чат панели. */
      files?: readonly ChatFile[];
    };

/** Параметры прошлого хода разговора — ответ на вопрос продолжает его с ними же. */
interface RunParams {
  model?: string;
  effort?: string;
  permissionMode?: string;
}

export interface ApplyDeps {
  inject: Inject;
  /** Параметры последнего хода по ключам разговора. */
  runParams: (keys: readonly string[]) => RunParams | undefined;
  /** Сколько ждать ответа маршрута отправки: новый ход отвечает потоком до конца. */
  sendWaitMs?: number;
  /** Метка отправки — повтор той же метки маршрут узнаёт и второй раз не шлёт. */
  clientId: string;
}

/**
 * Текст ответа на вопросы — в той же форме, что у телефона (`composeAnswer`):
 * один вопрос — выбранное через запятую; несколько — «заголовок: выбранное»
 * строкой на вопрос.
 */
export function answerText(
  questions: readonly InboxQuestion[],
  picks: readonly string[][],
): string {
  if (questions.length <= 1) return (picks[0] ?? []).join(', ');
  return questions
    .map((question, at) => {
      const chosen = picks[at] ?? [];
      if (chosen.length === 0) return '';
      return `${question.header || question.question || String(at + 1)}: ${chosen.join(', ')}`;
    })
    .filter(Boolean)
    .join('\n');
}

function parseBody(body: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(body) as unknown;
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** Понятная строка отказа маршрута — его же текст, без тела целиком. */
function refusal(reply: InjectReply): string {
  const body = parseBody(reply.body);
  const text = [body.message, body.error].find(
    (value): value is string => typeof value === 'string' && value.trim() !== '',
  );
  return `${reply.statusCode}${text ? ` ${cutHead(text, 200)}` : ''}`;
}

/** 404 самого Fastify — маршрута нет вовсе (а не «вопроса уже нет»). */
function routeMissing(reply: InjectReply): boolean {
  if (reply.statusCode !== 404) return false;
  const message = parseBody(reply.body).message;
  return typeof message === 'string' && /^Route .+ not found$/.test(message);
}

function outcomeOf(reply: InjectReply, goneCodes: readonly number[]): ApplyOutcome {
  if (routeMissing(reply)) return { ok: false, detail: `маршрут не найден (${reply.statusCode})` };
  // Вопрос права задачи ядра: он ЖДЁТ, просто не отсюда. «Уже не актуально» солгало бы человеку,
  // а ответ ядру Telegram доказать не может — нужен нонс окна или подпись телефона (W2-C).
  if (reply.statusCode === 409 && parseBody(reply.body).code === 'core_permit_browser_only') {
    return { ok: false, coreOnly: true, detail: refusal(reply) };
  }
  if (goneCodes.includes(reply.statusCode)) return { ok: false, gone: true };
  if (reply.statusCode >= 300) return { ok: false, detail: refusal(reply) };
  // `permission-decision` отвечает `{ok:false}`, когда такого запроса у разговора нет.
  if (parseBody(reply.body).ok === false) return { ok: false, gone: true };
  return { ok: true };
}

const enc = encodeURIComponent;

export async function applyAnswer(
  target: AskTarget,
  answer: Answer,
  deps: ApplyDeps,
): Promise<ApplyOutcome> {
  const post = (url: string, payload: Record<string, unknown>) =>
    deps.inject({ method: 'POST', url, payload });
  switch (target.kind) {
    case 'permission': {
      if (answer.kind !== 'decision') return { ok: false, detail: 'не то решение' };
      const reply = await post(`/api/chat/${enc(target.runKey)}/permission-decision`, {
        toolUseId: target.toolUseId,
        behavior: answer.behavior,
      });
      return outcomeOf(reply, [404, 409, 410]);
    }
    case 'relayPermission': {
      if (answer.kind !== 'decision') return { ok: false, detail: 'не то решение' };
      const reply = await post(`/api/outside/asks/${enc(target.toolUseId)}/answer`, {
        behavior: answer.behavior,
        ...(answer.behavior === 'deny' && answer.message ? { message: answer.message } : {}),
      });
      return outcomeOf(reply, [404, 409]);
    }
    case 'relayQuestion': {
      if (answer.kind !== 'questions') return { ok: false, detail: 'не то решение' };
      const answers: Record<string, string> = {};
      answer.questions.forEach((question, at) => {
        const chosen = answer.picks[at] ?? [];
        if (chosen.length) answers[question.question] = chosen.join(', ');
      });
      const reply = await post(`/api/outside/asks/${enc(target.toolUseId)}/answer`, { answers });
      return outcomeOf(reply, [404, 409]);
    }
    case 'deferred': {
      if (answer.kind !== 'decision') return { ok: false, detail: 'не то решение' };
      const reply = await post(`/api/chat/deferred/${enc(target.id)}/decision`, {
        behavior: answer.behavior,
        // Откуда ответили — подпись в списке D-n, а не право: решает маршрут.
        via: 'telegram',
      });
      const outcome = outcomeOf(reply, [404, 409, 410]);
      // Повтор решения маршрут принимает (200), но ничего не меняет: D-n уже решили
      // в окне или на телефоне. «Принято» и «✅ Разрешено» поверх чужого «нет»
      // солгали бы человеку — нажатие ни на что не повлияло, итог берётся из записи
      // (холодное ревью 23.10, D-L03).
      if (outcome.ok && parseBody(reply.body).changed === false) return { ok: false, gone: true };
      return outcome;
    }
    case 'coreAsk':
      // Вопрос ядра задач идёт портом команд Telegram (`core-ask-press.ts`), не маршрутом панели.
      return { ok: false, detail: 'вопрос ядра: ответ идёт портом команд Telegram' };
    case 'outsideQuestion':
      // Отвечают там, где сессия идёт: ход панели завёл бы её копию.
      return { ok: false, detail: 'вопрос сессии вне панели: ответ отсюда не доходит' };
    case 'question': {
      if (answer.kind !== 'questions') return { ok: false, detail: 'не то решение' };
      return postToChat(
        target,
        answerText(answer.questions, answer.picks),
        answer.files ?? [],
        deps,
      );
    }
  }
}

/**
 * Ответ владельца ответом (reply) на сообщение бота — следующим сообщением в
 * тот же чат: панельный — тем же путём, что ответ на вопрос (с картинками);
 * сессия вне панели (VS Code) — очередью `/api/outside/messages`, только текст.
 */
export async function sendChatText(
  route: ChatRoute,
  text: string,
  files: readonly ChatFile[],
  deps: ApplyDeps,
): Promise<ApplyOutcome> {
  if (route.outside) {
    if (!text.trim() || !route.sessionId) return { ok: false, detail: 'пустой ответ' };
    const reply = await deps.inject({
      method: 'POST',
      url: '/api/outside/messages',
      payload: { sessionId: route.sessionId, text },
    });
    return outcomeOf(reply, []);
  }
  if (!route.projectPath) return { ok: false, detail: 'не знаю папку проекта' };
  return postToChat(
    {
      chatId: route.chatId,
      projectPath: route.projectPath,
      ...(route.runKey ? { runKey: route.runKey } : {}),
      ...(route.sessionId ? { sessionId: route.sessionId } : {}),
    },
    text,
    files,
    deps,
  );
}

interface ChatAddress {
  chatId: string;
  projectPath: string;
  runKey?: string;
  sessionId?: string;
}

/**
 * Следующее сообщение в разговор, как с телефона: идёт ход — словом посреди хода
 * (или в очередь до его конца), не идёт — новым ходом с прежними моделью,
 * усилием и правами. Новый ход отвечает потоком до самого конца, поэтому ждём
 * недолго: молчание маршрута — ход начался.
 */
async function postToChat(
  target: ChatAddress,
  text: string,
  files: readonly ChatFile[],
  deps: ApplyDeps,
): Promise<ApplyOutcome> {
  if (!text.trim() && files.length === 0) return { ok: false, detail: 'пустой ответ' };
  const keys = [target.runKey, target.chatId, target.sessionId].filter((key): key is string =>
    Boolean(key),
  );
  const params = deps.runParams(keys);
  const mode = params?.permissionMode;
  const payload: Record<string, unknown> = {
    chatId: target.runKey ?? target.chatId,
    prompt: text,
    ...(target.sessionId ? { sessionId: target.sessionId } : {}),
    projectPath: target.projectPath,
    ...(files.length > 0 ? { files: files.map(({ name, base64 }) => ({ name, base64 })) } : {}),
    steer: true,
    queueIfBusy: true,
    clientId: deps.clientId,
    allowEdits: mode !== 'default' && mode !== 'plan',
    fullAccess: mode === 'bypassPermissions',
    ...(params?.model ? { model: params.model } : {}),
    ...(params?.effort ? { effort: params.effort } : {}),
  };
  const sent = deps.inject({ method: 'POST', url: '/api/chat/send', payload });
  const waited = await Promise.race([
    sent,
    new Promise<'streaming'>((resolve) => {
      const timer = setTimeout(() => resolve('streaming'), deps.sendWaitMs ?? 4_000);
      timer.unref?.();
    }),
  ]);
  if (waited === 'streaming') {
    // Ход идёт и пишет поток — ответ принят. Итог потока не нужен, но отказ в
    // нём не должен стать необработанным.
    sent.catch(() => undefined);
    return { ok: true };
  }
  return outcomeOf(waited, []);
}
