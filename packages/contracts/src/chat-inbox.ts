import {
  array,
  boolean,
  literal,
  number,
  object,
  record,
  string,
  union,
  unknown,
  type infer as Infer,
} from 'zod';

/**
 * «Что ждёт человека и что идёт прямо сейчас» — по ВСЕМ разговорам машины
 * одним ответом (`GET /api/chat/inbox`).
 *
 * Нужен телефону: вдали от стола человек не ходит по чатам по одному, чтобы
 * узнать, кто из агентов стоит на его ответе. Панель показывает вопрос в ленте
 * самого разговора; здесь те же вопросы собраны вместе, и каждый подписан, чей
 * он. Ответ уходит теми же маршрутами, что у ленты: решение по правам —
 * `permission-decision`, выбор вариантов —
 * следующим сообщением в разговор.
 */

/** Вопрос `AskUserQuestion` — одна его строка из массива `questions`. */
export const inboxQuestionSchema = object({
  question: string(),
  header: string().optional(),
  multiSelect: boolean().optional(),
  options: array(object({ label: string(), description: string().optional() })),
});
export type InboxQuestion = Infer<typeof inboxQuestionSchema>;

/**
 * Запуск агента (`Agent`/`Task`) — то, по чему человек решает «пускать ли»:
 * что поручено, каким агентом, на какой модели и с каким усилием, в фоне ли.
 * Модель и усилие — из вызова, а нет там — из описания агента (`agents/<тип>.md`).
 */
export const inboxLaunchSchema = object({
  description: string().optional(),
  subagentType: string().optional(),
  model: string().optional(),
  effort: string().optional(),
  background: boolean().optional(),
});
export type InboxLaunch = Infer<typeof inboxLaunchSchema>;

/**
 * Откуда вопрос: приложение (панель или сессия вне панели — терминал, VS Code),
 * CLI, группа разделения со стадией, фоновый ли это ход. По этой строке человек
 * на телефоне и в Telegram узнаёт, чей вопрос, не открывая чата.
 */
export const inboxSourceSchema = object({
  app: union([literal('agentdeck'), literal('outside')]),
  /** Имя CLI, как в списке провайдеров (`Claude Code`). */
  cli: string(),
  /** Вопрос задан из фона: у разговора нет хода, панель завела его под вопрос. */
  background: boolean().optional(),
  group: object({
    /** Номер группы с единицы — как в хабе. */
    index: number().int().positive(),
    title: string().optional(),
    stage: string().optional(),
    parentTitle: string().optional(),
  }).optional(),
});
export type InboxSource = Infer<typeof inboxSourceSchema>;

/**
 * Поля вопроса права задачи ядра (`CorePermitAsk` из `chat-handoff`, этап 10): телефон собирает
 * из них грант и ответ ядру и шлёт их командами, подписанными своим ключом. Маршрут прогона
 * (`permission-decision`) такую карточку отвергает: ответ ядру — human-strict (06 §Authority).
 */
export const inboxCorePermitSchema = object({
  taskId: string(),
  askId: string(),
  /** Пункт человека: 3 — адрес сервиса, 5 — грант на правку. */
  point: number(),
  options: array(string()),
  /** Ключ репозитория шага — проект гранта; `null` — ядро его ещё не назвало. */
  project: string().nullable(),
  /** Цель отказа от корня репозитория — маска гранта. */
  globs: array(string()),
});

/**
 * Одно ожидание. `key` устойчив между опросами: по нему клиент держит уже
 * выбранный ответ, пока сервер отдаёт тот же вопрос, и снимает его, когда вопрос
 * исчез (ответили за компьютером, прогон остановлен).
 */
export const inboxAskSchema = union([
  object({
    kind: literal('permission'),
    key: string(),
    toolUseId: string(),
    toolName: string(),
    input: unknown(),
    askedAt: string(),
    /**
     * Запрос прав сессии вне панели: его держит хук панели, решение уходит
     * маршрутом `/api/outside/asks`, а не `permission-decision` прогона.
     */
    relay: boolean().optional(),
    /** Запрос сделал субагент сессии вне панели (`agent_id` хука). */
    agentId: string().optional(),
    /** Запрос на запуск агента — подробности запуска. */
    launch: inboxLaunchSchema.optional(),
    /**
     * Вопрос права задачи ядра (`toolName` = `core-permit`): ответ уходит не маршрутом прогона,
     * а подписанными командами ядра (`/api/core/commands`), вопрос — `input.question`.
     */
    core: inboxCorePermitSchema.optional(),
  }),
  object({
    kind: literal('question'),
    key: string(),
    /** Вызов `AskUserQuestion`, которому принадлежит строка. */
    toolUseId: string().optional(),
    /** Номер строки в вызове: ответ на весь вызов собирается одним сообщением. */
    index: number().int().nonnegative(),
    /** Сколько строк в вызове — без этого клиент не знает, собран ли ответ. */
    total: number().int().positive(),
    question: inboxQuestionSchema,
    askedAt: string(),
    /**
     * Вопрос сессии вне панели, который ждёт ответа с телефона: хук панели
     * держит его и отдаст ответ CLI. Отвечают маршрутом `/api/outside/asks`,
     * а не сообщением в разговор.
     */
    relay: boolean().optional(),
    /** Вопрос задал субагент сессии вне панели (`agent_id` хука). */
    agentId: string().optional(),
  }),
]);
export type InboxAsk = Infer<typeof inboxAskSchema>;

export const inboxChatStatusSchema = union([
  literal('running'),
  literal('waiting'),
  literal('idle'),
]);
export type InboxChatStatus = Infer<typeof inboxChatStatusSchema>;

export const inboxChatSchema = object({
  /** Что открывает телефон: id сессии, а пока его нет — ключ прогона. */
  id: string(),
  /** Ключ прогона в реестре — им отвечают на права; нет прогона — нет и поля. */
  runKey: string().optional(),
  sessionId: string().optional(),
  title: string(),
  /** Имя папки проекта — как в списке чатов. */
  project: string(),
  projectPath: string(),
  /** Основная копия, когда разговор идёт в её git-копии: группируют по ней. */
  homeProjectPath: string().optional(),
  isSandbox: boolean(),
  /** `waiting` — есть что ответить; `running` — агент работает; `idle` — молчит. */
  status: inboxChatStatusSchema,
  /** Идёт ли прогон — и у ждущего тоже: вопрос бывает задан посреди хода. */
  running: boolean(),
  /**
   * Ход идёт вне панели — в терминале или VS Code, его видно только по
   * транскрипту. Сообщение панели начало бы второй ход рядом, поэтому пишут
   * сюда через `/api/outside/messages`: хук панели отдаёт текст агенту после
   * ближайшего шага. Вопросы и права такой сессии помечены `relay`.
   */
  outside: boolean().optional(),
  /**
   * Кто ведёт сессию — по полю `entrypoint` последней записи транскрипта:
   * панель (`claude -p`), VS Code, терминал или другой клиент. В отличие от
   * `outside` не гаснет, когда ход затих: по нему Telegram решает, можно ли
   * ответить на вопрос продолжением чата панели. Нет поля — CLI его не пишет.
   */
  client: union([
    literal('panel'),
    literal('vscode'),
    literal('terminal'),
    literal('other'),
  ]).optional(),
  /** Чей это разговор: приложение, CLI, группа и стадия. */
  source: inboxSourceSchema.optional(),
  /** Последнее движение: время транскрипта, начала прогона или вопроса. */
  updatedAt: string(),
  preview: string().optional(),
  asks: array(inboxAskSchema),
});
export type InboxChat = Infer<typeof inboxChatSchema>;
export type InboxClient = NonNullable<InboxChat['client']>;

/**
 * Отложенный вопрос D-n (`deferred-asks.ts`): прогон уже пошёл дальше, а
 * решение ждёт человека — сколько угодно долго. Отвечают маршрутом
 * `/api/chat/deferred/:id/decision`, а не `permission-decision`: карточки,
 * ждущей клика, у CLI больше нет.
 */
export const inboxDeferredSchema = object({
  id: string(),
  state: union([literal('waiting'), literal('allowed'), literal('expired')]),
  kind: union([literal('permission'), literal('branchGate')]),
  toolName: string(),
  summary: string(),
  /** Что впишется в файл (`Write`, `Edit`) — урезано и под маской (D-S03). */
  detail: string().optional(),
  /** Для агента, по-английски; человеку — `reasonCode` на языке клиента. */
  reason: string(),
  reasonCode: union([
    literal('group-rows'),
    literal('not-auto-approved'),
    literal('backend-guard'),
    literal('main-copy'),
  ]).optional(),
  reasonParams: object({ rule: string().optional(), match: string().optional() }).optional(),
  askedAt: string(),
  expiresAt: string(),
  retries: number().int().nonnegative().optional(),
  grantUntil: string().optional(),
  chatId: string().optional(),
  project: string().optional(),
  chatTitle: string().optional(),
  /** Номер группы с единицы — как в хабе. */
  group: number().int().positive().optional(),
  groupTitle: string().optional(),
});
export type InboxDeferred = Infer<typeof inboxDeferredSchema>;

export const chatInboxSchema = object({
  generatedAt: string(),
  chats: array(inboxChatSchema),
  /** Отложенные вопросы всех разговоров машины; нет поля — старый сервер. */
  deferred: array(inboxDeferredSchema).optional(),
});
export type ChatInbox = Infer<typeof chatInboxSchema>;

/**
 * Хук панели (`PermissionRequest`) сообщает о вопросе или запросе прав сессии
 * вне панели. Окно на компьютере показывает тот же запрос одновременно: чей
 * ответ первый, тот и принят.
 */
export const outsideAskRegisterSchema = object({
  toolUseId: string().min(1),
  sessionId: string().min(1),
  cwd: string().optional(),
  toolName: string().min(1),
  input: unknown().optional(),
  /**
   * Вызов субагента (`agent_id` входа хука): его вопрос лежит в собственном
   * транскрипте субагента, а в Telegram помечен «· субагент».
   */
  agentId: string().min(1).max(200).optional(),
  /**
   * Регистрация заново: панель перезапускалась и вопроса не знает. Что видел мост агента
   * в Telegram в миг вопроса, ей неизвестно — шлёт она.
   */
  again: boolean().optional(),
  /**
   * Когда стартовал процесс хука (мс эпохи). Мост агента спрашивает панель в тот же миг, а
   * регистрация приходит позже — после поиска вызова в транскрипте, до ~10 с.
   */
  startedAt: number().int().nonnegative().optional(),
});
export type OutsideAskRegister = Infer<typeof outsideAskRegisterSchema>;

/**
 * Ответ с телефона: на вопрос — текст вопроса → выбранное (несколько — через
 * запятую), на запрос прав — «разрешить» или «запретить».
 */
export const outsideAnswerSchema = union([
  object({ answers: record(string(), string()) }),
  object({
    behavior: union([literal('allow'), literal('deny')]),
    /**
     * Свой ответ владельца вместо «разрешить» (Telegram «✍️ Свой ответ»):
     * отказ, который несёт агенту этот текст, — агент продолжает с ним.
     */
    message: string().trim().min(1).max(2000).optional(),
  }),
]);
export type OutsideAnswer = Infer<typeof outsideAnswerSchema>;

/** Пересылка с компьютера на телефон: вопросы, права и сообщения посреди хода. */
export const outsideRelayStateSchema = object({
  /**
   * Пересылка включена И панель держит то, что обещает чужим мостам: если ответы
   * из Telegram включены в настройке, их бот правда шлёт вопросы сессий вне
   * панели (хуки стоят, опрос идёт без отказа). Другой мост в Telegram (свой у
   * агента) уступает панели по этому полю вместе с файлом настройки ответов —
   * отказ бота (тот же бот, что у агента) здесь читается как «выключено», иначе
   * вопрос не послал бы никто.
   */
  enabled: boolean(),
  /** Переключатель пересылки, как его поставил человек, — его показывают панель и телефон. */
  switchedOn: boolean(),
  /** Все три хука панели стоят и включены в настройках Claude Code. */
  installed: boolean(),
  /**
   * Хук прав стоит, но его таймаут короче ожидания ответа: без явного таймаута
   * CLI снимает хук через 60 с, и запрос с телефона пропадает раньше ответа.
   */
  shortTimeout: boolean(),
  /**
   * Команда хука панели — готовая строка для раздела «Хуки»: вписать хуки в
   * настройки Claude Code человек решает сам.
   */
  command: string(),
});
export type OutsideRelayState = Infer<typeof outsideRelayStateSchema>;

/** Сообщение с телефона в ход, идущий в терминале или VS Code. */
export const outsideMessageSendSchema = object({
  sessionId: string().min(1),
  text: string().trim().min(1).max(20_000),
  /**
   * Метка сообщения: повтор той же метки в той же сессии — то же сообщение, а не второе
   * (телефон потерял ответ, панель текст уже поставила в очередь). Нет метки — как раньше.
   */
  clientId: string().min(1).max(100).optional(),
});

export const outsideMessageSchema = object({
  id: string(),
  text: string(),
  queuedAt: string(),
  /** Когда хук отдал его агенту: после шага или в конце хода. Нет — ещё ждёт. */
  deliveredAt: string().optional(),
});
export type OutsideMessage = Infer<typeof outsideMessageSchema>;

export const outsideMessagesSchema = object({
  messages: array(outsideMessageSchema),
  /**
   * Хуки панели уже отзывались из этой сессии. Нет — сессия могла быть
   * запущена до их установки: Claude Code читает хуки на старте, и сообщение
   * дойдёт только после её перезапуска.
   */
  hooked: boolean(),
});
export type OutsideMessages = Infer<typeof outsideMessagesSchema>;
