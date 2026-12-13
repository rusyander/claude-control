import { statSync } from 'node:fs';
import type { FastifyInstance } from 'fastify';
import {
  outsideAnswerSchema,
  outsideAskRegisterSchema,
  outsideMessageSendSchema,
  type OutsideRelayState,
} from '@agentdeck/contracts/chat-inbox';
import type { ServerContext } from '../../../context.ts';
import {
  RELAY_WAIT_MS,
  type OutsideRelay,
} from '../../../domains/chat/outside-relay/outside-relay.ts';
import {
  installRelayHooks,
  relayHookCommand,
  relayHooksStatus,
  uninstallRelayHooks,
  type RelayHooksStatus,
} from '../../../domains/chat/outside-relay/outside-relay-install.ts';
import { apiTokenPath } from '../../../lib/api-token/api-token.ts';
import { humanOnly } from '../human-only/human-only.ts';
import { humanOnlyDepsFor } from '../human-only/human-only-deps.ts';

/** Самый короткий срез ожидания: хук между срезами смотрит, не ответили ли в окне. */
const MIN_WAIT_MS = 1_000;
/** Сколько живёт снимок хуков пересылки при неизменном файле настроек. */
export const HOOKS_STATUS_TTL_MS = 5_000;

/** Отпечаток файла настроек: время и размер; нет файла — свой знак. */
function settingsKey(file: string): string {
  try {
    const stat = statSync(file);
    return `${stat.mtimeMs}:${stat.size}`;
  } catch {
    return 'none';
  }
}

/**
 * Сессии вне панели — под контролем с телефона. Хук панели регистрирует
 * вопрос или запрос прав и ждёт (`/wait` держит запрос срезами), телефон
 * решает; сообщения с телефона хук забирает после шага (`/messages/take`).
 * Хуки в настройках Claude Code следуют переключателю (`syncRelayHooks`):
 * владелец 11.10 — «из коробки», без ручной установки.
 */
/** Команда хука этой панели: адрес API и файл токена. */
function panelRelayCommand(): string {
  return relayHookCommand(`http://127.0.0.1:${process.env.PORT ?? 5178}`, apiTokenPath());
}

/**
 * Хуки пересылки — по переключателю: включено — стоят, выключено — сняты.
 * Зовётся на старте панели и при каждом переключении. Сбой записи не валит
 * ни старт, ни запрос: настройки покажут «хука нет» и команду для «Хуков».
 * Каталога Claude нет (или ручной путь негоден) — не трогаем ничего: запись
 * хуков молча создала бы `~/.claude` у того, кто работает с другим CLI.
 */
export function syncRelayHooks(ctx: ServerContext): void {
  if (!ctx.location.isValid) return;
  const settings = ctx.location.paths.settings;
  try {
    if (ctx.store.getOutsideRelay()) {
      installRelayHooks(settings, ctx.store, panelRelayCommand(), ctx.backupDir);
    } else {
      uninstallRelayHooks(settings, ctx.store, ctx.backupDir);
    }
  } catch (error) {
    console.warn('outside relay: hooks sync failed', error);
  }
}

/**
 * Держит ли панель обещание, которое чужой мост в Telegram (свой у агента,
 * в настройках Claude Code) читает из `enabled` вместе с файлом настройки
 * ответов: «файл ответов включён и пересылка включена» для него значит «вопрос
 * пошлёт панель», и сам он молчит. Поэтому при включённых в настройке ответах
 * `enabled` правдив, только когда бот ответов правда шлёт вопросы сессий вне
 * панели: хуки стоят (иначе панель вопроса не увидит) и опрос идёт без отказа.
 * Отказ (тот же бот, что у агента; нет токена; 401; сеть) — «выключено», и
 * вопрос шлёт чужой мост: дубль хуже потери не бывает. Ответы в настройке
 * выключены — мост шлёт сам при любом `enabled`.
 */
function keepsPromise(
  status: RelayHooksStatus,
  answers: { covers: () => boolean; wanted?: () => boolean } | undefined,
): boolean {
  try {
    const wanted = answers?.wanted?.() ?? true;
    return !wanted || (status.installed && answers?.covers() === true);
  } catch {
    // Справка упала — обещать нечего: чужой мост пошлёт сам.
    return false;
  }
}

export function registerOutsideRelayRoutes(
  app: FastifyInstance,
  ctx: ServerContext,
  relay: OutsideRelay,
  /** Ход сессии вне панели кончился (`Stop` без сообщений) — для «Закончил» в Telegram. */
  turnEnded?: (sessionId: string) => void,
  /**
   * Ответы из Telegram: включены ли в настройке и доставляют ли вопросы и права
   * сами (опрос бота живёт, владелец задан, бот не чужой) — `TelegramAnswersCover`.
   */
  answers?: { covers: () => boolean; wanted?: () => boolean },
): void {
  // Настройки не читаются — хуков для телефона всё равно что нет: карточка
  // покажет команду, а не пропадёт вместе с ответом 500.
  //
  // `GET /api/outside/relay` спрашивает чужой мост в Telegram с пределом 800 мс:
  // опоздал ответ — мост пошлёт вопрос сам, и он придёт дважды. Поэтому ответ —
  // из памяти: файл настроек разбирается заново, только когда сменился
  // (время и размер) или снимку больше `HOOKS_STATUS_TTL_MS` (выключенные хуки
  // живут в состоянии панели, а не в файле).
  let cached: { key: string; at: number; status: RelayHooksStatus } | undefined;
  const hooksStatus = (): RelayHooksStatus => {
    const file = ctx.location.paths.settings;
    const key = settingsKey(file);
    const now = Date.now();
    if (cached && cached.key === key && now - cached.at < HOOKS_STATUS_TTL_MS) {
      return cached.status;
    }
    let status: RelayHooksStatus;
    try {
      status = relayHooksStatus(file, ctx.store);
    } catch {
      status = { installed: false, shortTimeout: false };
    }
    cached = { key, at: now, status };
    return status;
  };
  const state = (): OutsideRelayState => {
    const status = hooksStatus();
    const switchedOn = ctx.store.getOutsideRelay();
    return {
      enabled: switchedOn && keepsPromise(status, answers),
      switchedOn,
      ...status,
      command: panelRelayCommand(),
    };
  };

  app.get('/api/outside/relay', () => state());

  app.patch<{ Body: { enabled?: unknown } }>('/api/outside/relay', (req, reply) => {
    if (typeof req.body?.enabled !== 'boolean') return reply.code(400).send({ error: 'enabled' });
    ctx.store.setOutsideRelay(req.body.enabled);
    syncRelayHooks(ctx);
    cached = undefined;
    return state();
  });

  app.post('/api/outside/asks', (req, reply) => {
    const parsed = outsideAskRegisterSchema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: 'body' });
    return { intercept: relay.register(parsed.data) };
  });

  // `own=1` — ожидание хука панели; без пометки — слежка моста агента (`OutsideRelay.noteWatch`):
  // она открыта, пока длится этот запрос, — по её концам панель видит, что мост пропал.
  app.get<{ Params: { id: string }; Querystring: { ms?: string; own?: string } }>(
    '/api/outside/asks/:id/wait',
    (req) => {
      const ended = relay.noteWatch(req.params.id, req.query.own === '1');
      const asked = Number(req.query.ms);
      const ms = Number.isFinite(asked)
        ? Math.min(Math.max(asked, MIN_WAIT_MS), RELAY_WAIT_MS)
        : RELAY_WAIT_MS;
      return relay.wait(req.params.id, ms).finally(ended);
    },
  );

  // Ответ за человека от процесса модели панели — 403 (`human-only.ts`).
  app.post<{ Params: { id: string } }>(
    '/api/outside/asks/:id/answer',
    { preHandler: humanOnly(humanOnlyDepsFor()) },
    (req, reply) => {
      const parsed = outsideAnswerSchema.safeParse(req.body);
      if (!parsed.success) return reply.code(400).send({ error: 'body' });
      const decided = relay.decide(
        req.params.id,
        'answers' in parsed.data
          ? { state: 'answered', answers: parsed.data.answers }
          : {
              state: 'decided',
              behavior: parsed.data.behavior,
              ...(parsed.data.message ? { message: parsed.data.message } : {}),
            },
      );
      // Запроса уже нет — его решили в окне, отпустили или он истёк. Телефон
      // должен это сказать, а не сделать вид, что решение ушло.
      if (!decided) return reply.code(409).send({ error: 'gone' });
      return { ok: true };
    },
  );

  // `{by:'pc'}` — хук видел ответ в окне на компьютере; иное тело — причина неизвестна.
  app.post<{ Params: { id: string }; Body: { by?: unknown } | undefined }>(
    '/api/outside/asks/:id/release',
    (req) => ({
      ok: relay.release(req.params.id, req.body?.by === 'pc' ? 'pc' : undefined),
    }),
  );

  app.get<{ Querystring: { sessionId?: string } }>('/api/outside/messages', (req, reply) => {
    const sessionId = req.query.sessionId;
    if (!sessionId) return reply.code(400).send({ error: 'sessionId' });
    const { messages, hooked } = relay.listMessages(sessionId);
    return {
      hooked,
      messages: messages.map((message) => ({
        id: message.id,
        text: message.text,
        queuedAt: new Date(message.queuedAt).toISOString(),
        ...(message.deliveredAt !== undefined
          ? { deliveredAt: new Date(message.deliveredAt).toISOString() }
          : {}),
      })),
    };
  });

  app.post('/api/outside/messages', (req, reply) => {
    const parsed = outsideMessageSendSchema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: 'body' });
    // Выключено — хуки отпускают всё сразу, и сообщение молча ждало бы вечно.
    if (!ctx.store.getOutsideRelay()) return reply.code(409).send({ error: 'off' });
    const queued = relay.queue(parsed.data.sessionId, parsed.data.text, parsed.data.clientId);
    return { id: queued.id, ...(queued.duplicate ? { duplicate: true } : {}) };
  });

  app.post<{ Body: { sessionId?: unknown; event?: unknown } }>(
    '/api/outside/messages/take',
    (req, reply) => {
      const sessionId = req.body?.sessionId;
      if (typeof sessionId !== 'string' || !sessionId) {
        return reply.code(400).send({ error: 'sessionId' });
      }
      const texts = relay.takeMessages(sessionId);
      // Сообщение в очереди продолжает ход — он не кончился.
      if (req.body?.event === 'Stop' && texts.length === 0) {
        try {
          turnEnded?.(sessionId);
        } catch {
          // Уведомление — не часть ответа хуку: шаг сессии не ждёт и не падает.
        }
      }
      return { texts };
    },
  );
}
