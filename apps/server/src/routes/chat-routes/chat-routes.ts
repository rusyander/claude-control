import { dirname, join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { apiTokenPath } from '../../lib/api-token/api-token.ts';
import type { ServerContext } from '../../context.ts';
import type { ChatRunRegistry } from '../../domains/chat/ChatRunRegistry/ChatRunRegistry.ts';
import type { ChatSession } from '../../domains/chat/ChatSession/ChatSession.ts';
import type { CoreChatHistory } from '../../domains/chat/core-run/core-chat-history.ts';
import { registerChatTranscriptRoutes } from '../chat/transcript-routes/transcript-routes.ts';
import { registerChatBrowseRoutes } from '../chat/browse-routes.ts';
import { registerChatRunRoutes } from '../chat/run-routes/run-routes.ts';
import { registerChatArtifactRoutes } from '../chat/artifact-routes.ts';
import { registerChatCliRoutes } from '../chat/cli-routes/cli-routes.ts';
import { registerChatInboxRoutes } from '../chat/inbox-routes/inbox-routes.ts';
import { registerOutsideRelayRoutes } from '../chat/outside-relay-routes/outside-relay-routes.ts';
import { OutsideRelay } from '../../domains/chat/outside-relay/outside-relay.ts';
import { readToolResult } from '../../domains/chat/outside-relay/decision-proof.ts';
import { createRelayTrace } from '../../domains/notify/telegram-answers/relay-trace.ts';
import { registerDeferredRoutes } from '../chat/deferred-routes/deferred-routes.ts';

/**
 * Классификация ошибок CLI живёт в домене; здесь она переэкспортирована, чтобы
 * путь импорта у теста маршрутов остался прежним.
 */
export { isRetriableRunError } from '../../domains/chat/run-errors/run-errors.ts';

/**
 * Маршруты чата. Ответ отдаётся потоком (SSE): пользователь видит текст по мере
 * генерации, как в самом Claude Code.
 *
 * Прогоны живут в реестре, отвязанном от HTTP-запроса: обрыв соединения или уход
 * на другую вкладку не убивают агента, а к идущему прогону можно переподключиться
 * потоком, догнав пропущенное. Остановка — только по явной кнопке.
 *
 * Реестр приходит снаружи и параметр обязателен: он живёт дольше запроса, и
 * создать его должен тот, кто сможет погасить прогоны при выходе, — `index.ts`.
 * Прежнее значение по умолчанию это молча ломало: модуль заводил собственный
 * реестр, до которого снаружи было уже не дотянуться. В тестах передача реестра
 * — единственный способ поставить маршруты в состояние «прогон уже идёт», не
 * запуская настоящий CLI.
 *
 * Сами маршруты разложены по `chat/*`: чтение переписки, обзор диска, прогон
 * агента и артефакты песочницы; здесь только сборка.
 */
/**
 * Ретранслятор вопросов сессий из терминала и VS Code — один на сервер: его
 * держат сводка, маршруты хука и ответы из Telegram (причина, по которой
 * отпущен запрос, закрывает сообщение «Отвечено на компьютере»).
 */
export function createOutsideRelay(
  ctx: ServerContext,
  registry: ChatRunRegistry,
  /** Запрос отпущен — толчок сверки ответов из Telegram (`TelegramAnswersCover.kick`). */
  released?: () => void,
): OutsideRelay {
  const trace = createRelayTrace(() => ctx.location.paths.appData);
  return new OutsideRelay({
    enabled: () => ctx.store.getOutsideRelay(),
    ownSession: (sessionId) => registry.active().some((run) => run.sessionId === sessionId),
    // Рядом с токеном: хук находит папку от своего `--token-file`.
    flagDir: join(dirname(apiTokenPath()), 'outside-queue'),
    trace: (event, facts) => trace(event, facts),
    // Мост агента пропал — тот же толчок: вопрос, уступленный ему, берёт панель сразу.
    ...(released ? { onReleased: () => released(), onBridgeLost: () => released() } : {}),
    // Чьё решение о правах применил CLI, когда окно и телефон ответили разом.
    resultOf: (ask) => readToolResult(join(ctx.location.paths.root, 'projects'), ask),
  });
}

/** Общий ретранслятор и справка об ответах из Telegram: включены ли и доставляют ли вопросы сами. */
export interface OutsideRelayWiring {
  relay?: OutsideRelay;
  answers?: { covers: () => boolean; wanted?: () => boolean };
}

export function registerChatRoutes(
  app: FastifyInstance,
  ctx: ServerContext,
  registry: ChatRunRegistry,
  /**
   * Права и автоподтверждение — общие на сервер: тумблер, щёлкнутый в чате, и
   * решение по правам должны попадать в тот же объект, что читает прогон.
   * Обязателен нарочно: забытый аргумент завёл бы второе, молчаливое состояние.
   */
  session: ChatSession,
  /** Ждёт ли разговор дерева человека — метка «ждёт вас» в списке чатов. */
  awaitsYou?: (chatId: string) => boolean,
  /** Разговор группы на паузе — досылку без человека не принимает. */
  heldOf?: (chatId: string) => boolean,
  /** Ход сессии вне панели кончился — «Закончил» в Telegram после долгой работы. */
  outsideTurnEnded?: (sessionId: string) => void,
  /** Журнал сжатий контура из звена ядра (C3b) — подпись «контур сжал историю» в ленте. */
  summarizedIds?: () => Promise<Set<string>>,
  /** История разговоров не-Claude CLI из видов сеансов ядра — лента, список и опрос. */
  coreHistory?: CoreChatHistory,
  /** Ретранслятор от сборки сервера; нет — свой (тесты маршрутов). */
  outside?: OutsideRelayWiring,
): void {
  registerChatTranscriptRoutes(
    app,
    ctx,
    (chatId) => registry.isProcessAlive(chatId),
    awaitsYou,
    summarizedIds,
    coreHistory,
  );
  // История агентов и ход субагента — у ядра (`/api/core/agents`, этап 11 W3-17), транскрипты не читаются.
  registerChatBrowseRoutes(app, ctx);
  registerChatRunRoutes(app, ctx, registry, session, heldOf, coreHistory?.adopt);
  registerChatArtifactRoutes(app, ctx);
  registerChatCliRoutes(app, undefined, () => ctx.store);
  // Вопросы сессий из терминала и VS Code: сводка помечает те, что ждут
  // телефона, маршруты ретранслятора их закрывают — объект один на обоих.
  const relay = outside?.relay ?? createOutsideRelay(ctx, registry);
  registerChatInboxRoutes(app, ctx, registry, session, relay);
  registerOutsideRelayRoutes(app, ctx, relay, outsideTurnEnded, outside?.answers);
  // Отложенные вопросы D-n: список и решение человека (`deferred-routes.ts`).
  registerDeferredRoutes(app, ctx, registry);
}
