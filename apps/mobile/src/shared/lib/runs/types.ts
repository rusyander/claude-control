import type { MessageUsage } from '@agentdeck/contracts';
import type { CorePermitAsk, HandoffRefusal } from '@agentdeck/contracts/chat-handoff';

/**
 * Модель прогона — та же, что в панели: события потока одни и те же, и
 * расхождение здесь означало бы, что телефон показывает не то, что браузер.
 */

export interface StreamedTool {
  name: string;
  input: string;
  id?: string;
  usage?: MessageUsage;
  /** Вопрос, закрытый автономией чата: что выбрано за человека. */
  autoPicks?: { question: string; label: string }[];
  /** Когда вызов дошёл до телефона — порядок карточек вопроса, пока их нет в сводке. */
  at?: number;
}

/** Запрос агента на разрешение инструмента — ждёт ответа человека. */
export interface PendingPermission {
  toolName: string;
  input: unknown;
  toolUseId: string;
  /** Вопрос права задачи ядра: ответ — подписанными командами ядра, не маршрутом прогона. */
  core?: CorePermitAsk;
}

/** Вложение: сервер ждёт имя и base64, размер ограничен телом запроса. */
export interface Upload {
  name: string;
  base64: string;
}

/** Дописанное, пока агент занят: уйдёт, как только он освободится. */
export interface QueuedMessage {
  id: string;
  prompt: string;
  allowEdits?: boolean;
  autoApprove?: boolean;
  model?: string;
  effort?: string;
  files?: Upload[];
  /** Метка уже уходившего на ходу слова: досылку сервер узнает как повтор (карточка 33). */
  clientId?: string;
  /**
   * Отправка не дошла до панели по сети: сообщение лежит в исходящих и уйдёт, когда панель
   * снова ответит. Без пометки — ждёт конца хода агента, как задумано (15.1 ack).
   */
  undelivered?: boolean;
}

export type RunStatus = 'idle' | 'running' | 'waiting' | 'done' | 'error' | 'stopped';

export interface AgentRun {
  id: string;
  sessionId?: string;
  projectPath?: string;
  status: RunStatus;
  text: string;
  thinking: string;
  tools: StreamedTool[];
  costUsd?: number;
  tokens: number;
  textUsage?: MessageUsage;
  limitResetsAt?: number;
  error?: string;
  errorCode?: string;
  errorRetriable?: boolean;
  /**
   * Ошибка — текст самой панели по коду (отказ ядра в ходе чата, s10 G7): экран показывает перевод
   * кода. `message` — к какой строке `error` относится: другая ошибка поверх — перевода нет.
   */
  errorPanel?: { message: string; code: string; params?: Record<string, string> };
  /** Ключ прогона НА СЕРВЕРЕ — отличается от id, если чат начали в другом месте. */
  serverRunId?: string;
  askedQuestion: boolean;
  permissions: PendingPermission[];
  queued: QueuedMessage[];
  /** Слова, переданные агенту посреди хода: он учтёт их на ближайшем шаге. */
  steered?: string[];
  lastPrompt?: string;
  allowEdits?: boolean;
  autoApprove?: boolean;
  model?: string;
  effort?: string;
  lastEventAt: number;
  /**
   * Когда сервер завёл прогон, по его часам. По нему опрос `/chat/active`
   * отличает НОВЫЙ ход в том же разговоре от только что законченного, который
   * сервер ещё минуту держит в списке для догона.
   */
  startedAt?: number;
  /**
   * Начало текущего хода внутри прогона, по часам сервера (`nextTurn`): чат на ядре отдаёт слово
   * «на ходу» новым ходом того же прогона. С этой отметки лента считает ход живым — раньше
   * записанное принадлежит прошлому ходу. Нет отметки — ход начался с прогоном (`startedAt`).
   */
  turnAt?: number;
  /** Разговор, в котором работа продолжена чистой сессией: экран уходит в него. */
  handoffTo?: string;
  /**
   * Поток замолчал дольше срока и переподключается с последнего `seq`. Пока
   * метка стоит, экран говорит об этом словами, а не крутит «работает».
   */
  stalled?: boolean;
  /**
   * Прогон подхвачен уже законченным: поток дотягивает только хвост — расход,
   * вопрос, — а текст в пузырь не набирается, он давно в истории. Иначе после
   * запуска приложения ответ печатался бы с нуля поверх прочитанного.
   */
  tailOnly?: boolean;
  /**
   * Когда телефон узнал, что ход кончился, — по своим часам. Ставится и там, где
   * экран конца не видел: ход подхвачен уже законченным, поток привёл в новый ход
   * того же разговора. По смене отметки экран перечитывает транскрипт — иначе
   * ответ, который агент уже дал, показывался только после перезапуска.
   */
  endedAt?: number;
  /**
   * Отправка, не дошедшая по сети: её текст и метка. Повтор того же текста идёт с
   * той же меткой — если первый запрос всё же дошёл до сервера, он узнает повтор
   * и не отдаст агенту сообщение дважды.
   */
  unsent?: { prompt: string; clientId: string };
}

export interface StartInput {
  chatId: string;
  prompt: string;
  sessionId?: string;
  allowEdits?: boolean;
  projectPath?: string;
  autoApprove?: boolean;
  model?: string;
  effort?: string;
  files?: Upload[];
  /** Метка сообщения — повтор уже переданного сервер узнаёт по ней. */
  clientId?: string;
  /** Отправляет само приложение (очередь): группу на паузе это не будит — 409 `group_paused`. */
  automatic?: boolean;
}

/**
 * Строка ответа `/chat/active`: что сервер ведёт сейчас и что закончил в окне
 * догона (60 с). `status` отличает одно от другого — без него законченный
 * прогон выглядел бы идущим до конца окна.
 */
export interface ActiveRunInfo {
  chatId: string;
  sessionId?: string;
  projectPath?: string;
  seq: number;
  startedAt: number;
  status?: 'running' | 'done';
  finishedAt?: number;
}

export type ChatEvent =
  | { kind: 'session'; sessionId: string; model: string; tools: number; startedAt?: number }
  | { kind: 'text'; text: string }
  /** Слово человека ушло агенту посреди хода (с любого устройства). */
  | { kind: 'steer'; text: string; at: string }
  /**
   * Слово «на ходу» доставлено, и с него начался следующий ход ТОГО ЖЕ прогона (чат на ядре).
   * `at` — мс по часам сервера. Копия события сервера (`domains/chat/chat-events.ts`).
   */
  | { kind: 'nextTurn'; prompt: string; at: number }
  | { kind: 'thinking'; text: string }
  | { kind: 'tool'; name: string; input: unknown; id: string }
  | { kind: 'limit'; resetsAt: number; type: string; status: string }
  | {
      kind: 'usage';
      input: number;
      output: number;
      cacheRead: number;
      cacheCreation: number;
      cacheCreation1h?: number;
      model?: string;
      costUsd?: number;
      toolIds?: string[];
      /** Остаток сверки с итогом прогона — в счётчик, но не к действию. */
      remainder?: boolean;
    }
  | { kind: 'done'; costUsd: number; durationMs: number; sessionId: string }
  | {
      kind: 'error';
      message: string;
      retriable?: boolean;
      /** Код текста сервера (`cli-outdated`, отказ ядра в ходе чата…) и его подстановки. */
      code?: string;
      params?: Record<string, string>;
      /** Текст — сама панель по коду: телефон показывает перевод кода, а не русскую строку. */
      panel?: boolean;
    }
  | {
      kind: 'permission';
      toolName: string;
      input: unknown;
      toolUseId: string;
      core?: CorePermitAsk;
    }
  | { kind: 'permissionResolved'; toolUseId: string; behavior: 'allow' | 'deny' }
  /** Вопрос агента закрыла автономия чата — ответа человека он больше не ждёт. */
  | { kind: 'autoPick'; toolUseId: string; picks: { question: string; label: string }[] }
  /**
   * Работа продолжена в чистой сессии (или не продолжена — тогда есть `reason`).
   * Приходит последним кадром закрываемого прогона; по `chatId` экран уходит в
   * новый разговор, а не остаётся смотреть на завершённый — как вкладка панели.
   */
  | {
      kind: 'handoff';
      chatId?: string;
      path?: string;
      chainDepth?: number;
      reason?: HandoffRefusal;
      contextTokens?: number;
    };

/** Итог приёма отправки: поле ввода очищается только после `ok`. */
export type SendOutcome = { ok: true } | { ok: false; code?: string; message: string };

export const EMPTY_RUN: AgentRun = {
  id: '',
  status: 'idle',
  text: '',
  thinking: '',
  tools: [],
  tokens: 0,
  askedQuestion: false,
  permissions: [],
  queued: [],
  lastEventAt: 0,
};

/**
 * Что принадлежит ходу, а не разговору: с новым ходом начинается заново.
 * `EMPTY_RUN` этого не делает — необязательных полей в нём нет, и слияние с
 * прежней записью их оставляло: ошибка прошлого хода висела под новым (и
 * объявляла его упавшим по концу), а `tailOnly` подхваченного хвоста глушил
 * текст хода, начатого после него с телефона.
 */
export const TURN_RESET: Partial<AgentRun> = {
  status: 'running',
  text: '',
  thinking: '',
  tools: [],
  permissions: [],
  askedQuestion: false,
  tokens: 0,
  textUsage: undefined,
  costUsd: undefined,
  error: undefined,
  errorCode: undefined,
  errorRetriable: undefined,
  tailOnly: undefined,
  lastPrompt: undefined,
  steered: undefined,
  turnAt: undefined,
  handoffTo: undefined,
  stalled: undefined,
};
