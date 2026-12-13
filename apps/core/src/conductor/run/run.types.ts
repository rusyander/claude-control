import type { HumanAskSource } from '@agentdeck/contracts/core/journal';
import type { Scenario, ScenarioRef } from '@agentdeck/contracts/core/scenario';
import type { WindowDecision } from '@agentdeck/contracts/core/economy';
import type { SendOrigin } from '@agentdeck/contracts/core/user-layer';
import type { SendImage } from '@agentdeck/contracts/core/ask';
import type { LiveTask } from '../../journal/resume.ts';
import type { ContourPolicy } from '../../policy/resolve/resolve.types.ts';
import type { RoutingEnv } from '../scenario/index.ts';
import type { SeatPort } from '../schedule/schedule.types.ts';
import type { XlChildren } from '../split/xl-wait.ts';
import type { BriefSection, ConductorHooks, StepCtx } from './hooks.types.ts';

/**
 * Шов исполнителя дирижёра (этап 4, CD§9): исполнитель (`conductor/run/`) зовёт зоны только через
 * эти крючки, зоны не зовут друг друга. Типы решений живут у владельцев (P01: `NextStepDecision`
 * в `conductor/next/`, `SafepointDecision` в `conductor/safepoint/`), здесь — только шов. Контексты,
 * вердикты и сами крючки — в `hooks.types.ts` (переотданы ниже, пути импорта прежние).
 */

export type {
  BriefSection,
  BriefSectionId,
  ConductorHooks,
  CoreWrite,
  CoreWriteIntent,
  HookVerdict,
  Outgoing,
  PublishOutcome,
  StepCtx,
  UnitCtx,
} from './hooks.types.ts';

/**
 * Один подъём вопроса для всех источников (G15): MCP `ask_human`/`blocker`, отказ допуска, сам
 * дирижёр (точки 6/7/8/10) и сверка outbox (`reconcile`, точка 4).
 */
export interface HumanPointRaise {
  source: HumanAskSource;
  stepId: string | null;
  sessionId: string | null;
  action: { kind: string; target: string } | null;
  /** Точки ядра названы прямо; MCP и допуск идут через `decideHumanPoint`. */
  point: 4 | 6 | 7 | 8 | 10 | null;
  dedupe: string | null;
  question: string;
  options: string[];
  recommendation: string;
  blocking: boolean;
}

/** Выход `conductor/next` — живёт у судьи (`conductor/next/next.types.ts`), здесь только ссылка. */
export type { NextAction } from '../next/next.types.ts';

/** События живой сессии шага, уже без истории прикреплённого потока (F-105). */
export interface SessionEvents {
  turnEnded(): void;
  /** Инструмент запрошен (`+1`) или вернул результат (`-1`): безопасная точка (G10). */
  tool(delta: 1 | -1): void;
  ended(): void;
  /**
   * Этап 12 (P170): ход кончился ошибкой с текстом CLI «войдите заново» (`CliAdapter.loginLost`).
   * Зовётся ДО `turnEnded` того же хода; решает перечитанный вход (`conductor/human/login-ask.ts`).
   */
  loginLost?(text: string): void;
  /**
   * Этап 12 (L3): ход кончился ошибкой (любой: окно, сеть, вход). Зовётся ДО `turnEnded` того же
   * хода; по нему новая сессия чата после снятия знает, что слово человека осталось без ответа.
   */
  turnError?(text: string): void;
  /**
   * Ход кончился ошибкой API/транспорта (`turn.ended.apiError`): маршрут отказал посреди сессии
   * (модель упала под маршрутизатором — прогон P11 13.11). Зовётся ДО `turnEnded` того же хода;
   * конец хода несёт `routeError` — дирижёр спрашивает маршрут, а не напоминает (`route-retry`).
   */
  routeFailed?(text: string): void;
}

/** Перечитанный вход маршрута: `unknown` — прочесть нельзя (тогда обычный путь сбоя хода). */
export type LoginState = 'up' | 'absent' | 'unknown';

/**
 * Чей отказ открыть сессию, когда исполнителю это важно: `route-unavailable` — маршрут отказал
 * `route_unavailable` (среда: модель упала и не загрузилась), шаг на пределе отказов кончается
 * `no-route`; `aborted` — подготовку сняли (задача кончилась, ядро останавливается), отказ не считается;
 * `slot-busy` — делегат не стал ждать занятое место карты своей модели (F-118): отказ записан, но в
 * `SESSION_REFUSALS_CAP` не входит — повтор судится заново и по занятому месту идёт на D.
 */
export type SessionRefusalKind = 'route-unavailable' | 'aborted' | 'slot-busy';

export interface SessionRefusal {
  reason: string;
  kind?: SessionRefusalKind;
}

/**
 * Дорога сессии для исполнителя: прикрепить прежнюю живую или запустить новую, послать, снять.
 * Ядро — `bootstrap/conductor-wiring/loop.ts` поверх `SessionRoad`; тесты — подделка.
 */
export interface SessionPort {
  /** `signal` — снятие подготовки: долгие ожидания маршрута уходят отказом `aborted`. */
  open(
    s: StepCtx,
    brief: BriefSection[],
    on: SessionEvents,
    signal?: AbortSignal,
  ): Promise<{ ok: true; sessionId: string; resumed: boolean } | ({ ok: false } & SessionRefusal)>;
  /**
   * `cmdId` — ключ дубля: та же отправка после перезапуска ядра не уходит второй раз. `origin` —
   * чья отправка (P37): слово человека получает строку `agentdeck-from: human`; нет — платформа.
   */
  send(
    sessionId: string,
    text: string,
    cmdId: string,
    origin?: SendOrigin,
    /** Картинки к этой отправке (первое слово вопроса «ask»); нет — только текст. */
    images?: readonly SendImage[],
  ): Promise<void>;
  end(sessionId: string, mode: 'soft' | 'tree'): Promise<void>;
  /**
   * Спросить маршрут живой сессии после её хода, кончившегося ошибкой маршрута (`route-retry`):
   * тот же путь, что при подготовке (`route.endpoint` на той же аренде — упавшая своя модель
   * перезагружается). `null` — маршрут жив (тот же адрес), сессию можно продолжать; иначе отказ
   * с причиной (`aborted` — снятие, не считается). Нет метода или сессии в книге — просто повтор.
   */
  consult?(sessionId: string, signal?: AbortSignal): Promise<SessionRefusal | null>;
  /**
   * Сменить модель живой сессии со следующего хода (`CliAdapter.setModel`, фаза N). `requestId` —
   * ключ запроса CLI. Сессии нет или её CLI модель на ходу не меняет — `ok: false` с причиной.
   * Нет метода — порт смены не умеет, модель берёт следующий сеанс.
   */
  setModel?(sessionId: string, model: string, requestId: string): Promise<SessionModelSwitch>;
}

/** Исход смены модели живой сессии: `model` — имя, которое назвал CLI. */
export type SessionModelSwitch = { ok: true; model: string } | { ok: false; reason: string };

export interface RunDeps {
  hooks: readonly ConductorHooks[];
  scenarioOf(ref: ScenarioRef): Scenario | undefined;
  /**
   * Почему версия сценария не читается, когда файл есть, а разбор его отказал (шаг с id, который
   * ядро выдаёт само, версия библиотеки до запрета, F-74): исполнитель кончает задачу с этой
   * причиной, а не спит на `scenario.missing`. Нет метода или причины — версии просто нет.
   */
  scenarioProblemOf?(ref: ScenarioRef): string | undefined;
  sessions: SessionPort;
  /** Один подъём вопроса (G15) — `raiseHumanPoint` зоны E. */
  raise(r: HumanPointRaise): { kind: string; askId?: string };
  /** Каталог копии единицы, когда крючок копии её сделал; иначе null. */
  copyDirOf?(unitId: string): string | null;
  now(): number;
  note?(event: string, data: Record<string, unknown>): void;
  /**
   * Шаг ухода за открытыми вопросами (E: напоминания, срок): ожидание без событий иначе их не
   * сделает. По умолчанию минута.
   */
  upkeepEveryMs?: number;
  /** Экономика этапа 5 (окно, продолжение, бриф, токены); нет — шаги идут, как на этапе 4. */
  economy?: RunEconomy;
  /**
   * Распределитель мест сеансов (этап 11, P141): шаг берёт место до сеанса и отдаёт его на конце,
   * паузе и вопросе человеку. Нет — места не считаются (как до этапа 11).
   */
  allocator?: SeatPort;
  /**
   * Дети XL (Q-2 s11): родитель ждёт их и запускает части, чьи зависимости сданы. Нет порта —
   * родитель XL кончается на запуске, как до Q-2.
   */
  xl?: XlPort;
  /**
   * Перечитать вход CLI маршрута после ошибки «войдите заново» (этап 12, P170). Нет порта —
   * `unknown`: ход с такой ошибкой кончается обычным путём, вопроса пункта 4 нет.
   */
  loginState?(adapter: string, routeId: string): Promise<LoginState>;
}

/** Порт детей XL исполнителю: что знает журнал родителя и детей, и запуск следующей волны. */
export interface XlPort {
  /** Дети этой задачи; `null` — задача не родитель XL. Синхронно: суд зовёт его каждый круг. */
  childrenOf(task: LiveTask): XlChildren | null;
  /** Создать дочерние задачи частей `names` последнего деления (повтор находит созданных). */
  launch(task: LiveTask, names: readonly string[]): Promise<void>;
  /**
   * Родитель ждёт детей и своих сеансов больше не откроет (`xlParentIdle`): аренды маршрутов
   * его сеансов отпускаются сейчас, а не в конце задачи — место своей модели нужно детям.
   * Нет — аренды живут до конца родителя.
   */
  idle?(task: LiveTask): Promise<void>;
}

/**
 * Порт экономики исполнителя (этап 5, W): судьи живут у владельцев (окно — L, модель и
 * продолжение — E, бриф и дельта — C), здесь только то, что исполнитель у них спрашивает.
 * Собирает его `bootstrap/economy-wiring/continuation.ts`.
 */
export interface RunEconomy {
  /** Вердикты окна маршрута сейчас: книга окон (L) и сеть до маршрута (P116). */
  windows(routeId: string): readonly WindowDecision[];
  /** Вход суда маршрута шага: окна всех маршрутов набора задачи (судья `tier` пропускает держащие). */
  routingEnv?(task: LiveTask): RoutingEnv;
  /**
   * Экономика готова судить задачу: чтения, которые начинает сам `routingEnv` (списки моделей
   * маршрутов), дочитаны. Исполнитель ждёт её до первого `routingEnv` задачи и снова всякий раз, когда
   * набор маршрутов задачи сменился (F-123, F-137), а слот слияния, которому суд отказал только
   * потому, что список моделей ещё не прочитан, ждёт её же перед судом заново (`perform.ts`): слот на
   * «ещё не прочитано» не закрывается отказом без повтора. Нет — не ждёт.
   */
  ready?(task: LiveTask): Promise<void>;
  /** Предел ожидания `ready`, мс; нет — `ECONOMY_READY_MS`. Не готовая за предел — задача идёт дальше. */
  readyMs?: number;
  /**
   * Активный контур панели сейчас — тот же, что входит в `routingEnv`: суд `next` судит по нему
   * второе ревью (другой CLI после контура, W3-D). Нет — без контура.
   */
  contour?(): ContourPolicy | undefined;
  /**
   * Значения секретов, которые маска брифа шага знает ДО запуска сессии (C `known`, P61): секреты
   * пина. Ими мерят крючок брифа правки и `briefRefusal`: маска удлиняет короткое значение, и
   * меренный без них бриф проходил проверку, а уже запущенная сессия кончалась `brief-over-budget`.
   * Токен нового сеанса и ключи, что дорога прочтёт для него, до запуска не известны — их ловит
   * `opening` (тот же отказ, уже после запуска).
   */
  briefKnown?(task: LiveTask, s: StepCtx): readonly string[];
  /**
   * Запас мерки до запуска: значения пина короче маски под любым именем — ключ маршрута
   * (`LLAMA_ACCESS=llamakey1`) бриф сессии замаскирует, а до запуска, чей он, не известно. Только
   * для мерки: маска короче себя значение лишь удлиняет, а маскировать им текст нельзя — под
   * несекретным именем лежат и имена пользователей, и хосты.
   */
  briefReserve?(task: LiveTask, s: StepCtx): readonly string[];
  /**
   * Страж среза: все значения пина не короче порога маски, любой длины и под любым именем. Срез
   * строки брифа посреди такого значения убирает начатую часть — бриф сессии маскирует ключ
   * маршрута только целиком, и его начало (`localrouteke […]`) дошло бы до модели. На мерку не влияет.
   */
  briefGuard?(task: LiveTask, s: StepCtx): readonly string[];
  /** Бриф сверх бюджета — причина с корзинами (03:136); `null` — в бюджете. До запуска сессии. */
  briefRefusal?(task: LiveTask, s: StepCtx, sections: readonly BriefSection[]): string | null;
  /**
   * Первое сообщение открытой сессии: бриф новому сеансу, дельта возобновлённому разговору;
   * `null` — модель уже всё видела. Бросает `BriefOverBudget`. Шагу ревью к нему — пакет единицы
   * (дифф читается из git, поэтому ответ может быть обещанием). `brief.sent` (C) не пишет — его
   * пишет `openingDelivered` (D4): экономика, что даёт `opening` без `openingDelivered`, строки
   * `brief.sent` не пишет никогда, и каждая сессия получает вводную целиком. Вместе их отдаёт
   * `createRunEconomy`; один `opening` — только у подделок в проверках исполнителя.
   */
  opening?(
    task: LiveTask,
    s: StepCtx,
    sessionId: string,
    sections: readonly BriefSection[],
  ): string | null | Promise<string | null>;
  /**
   * Исход отправки слова `opening` этой сессии: `true` — хост подтвердил запись, пишется
   * `brief.sent` (C); `false` — не дошло, собранное забывается. Раньше `brief.sent` писался при
   * сборке, и журнал называл отосланной вводную, которая до CLI не дошла (D4).
   */
  openingDelivered?(task: LiveTask, s: StepCtx, sessionId: string, delivered: boolean): void;
  /** Выученный предел токенов шага (p90 × 1.5); нет — только сценарий. */
  learnedTokens?(
    task: LiveTask,
    step: { stepId: string; unitId: string; kind: string },
  ): number | undefined;
  /** Перепроверка окна без срока сброса (сеть, исчерпание), мс; по умолчанию 5 с. */
  recheckMs?: number;
  /**
   * Прогрев кэша (G8): по живым сессиям в конце хода — каким послать слово прогрева (решает E,
   * `decideKeepWarm`). Отправляет и журналит исполнитель; зовётся по такту.
   */
  keepWarm?(task: LiveTask, idle: readonly IdleSession[]): KeepWarmPing[];
  /** Такт прогрева, мс; по умолчанию минута. */
  keepWarmTickMs?: number;
}

/** Живая сессия в конце хода, без открытого инструмента. */
export interface IdleSession {
  sessionId: string;
  stepId: string;
  /** seq конца последнего хода шага (пинг его не двигает): новое ожидание — новый счёт пингов. */
  turnSeq: number;
  /** Шаг стоит не по воле модели: открыт вопрос человеку по нему — ход кэш не держит. */
  parked: boolean;
}

export interface KeepWarmPing {
  sessionId: string;
  word: string;
  /** Числа и причины решения — в строку журнала. */
  reasons: string[];
  numbers: Record<string, number>;
}

export interface RunHandle {
  /** Исполнитель остановлен: живые сессии сняты `soft`, задача не тронута — её продолжит `resume()`. */
  stop(sessions?: 'end' | 'keep'): Promise<void>;
  /**
   * Ближайшее «ждать», когда в этом процессе ничего не идёт: ни одной работающей сессии, ни
   * таймера срока. Ответ — причина ожидания (конец задачи, вопрос человеку, фаза 6).
   */
  idle(): Promise<string>;
  /** Решить заново сейчас: часы прыгнули (сон машины) или срок вычислен вне таймера. */
  wake(): void;
}

/** Живая сессия шага в этом процессе (конец хода не журналится, F08). */
export interface LiveSession {
  sessionId: string;
  /** `routeError` — ход кончился ошибкой маршрута (`SessionEvents.routeFailed`), её текст. */
  turnEnd: { seq: number; routeError?: string } | null;
  ended: boolean;
  toolsOpen: number;
  /** seq последней нашей отправки: `step_done` после неё — ход «с заявлением». */
  sentSeq: number;
  /** seq журнала, на котором для этого конца хода уже искали недоставленное слово человека. */
  checkedSeq?: number;
  /**
   * Смена модели на ходу (фаза N): `openedSeq` — seq журнала при открытии сессии (правку раньше
   * неё сеанс уже взял при запуске), `switchedSeq` — последняя правка модели, по которой смену
   * уже пробовали, `model` — модель, которую CLI назвал после удачной смены.
   */
  openedSeq?: number;
  switchedSeq?: number;
  model?: string;
  /**
   * Идёт ход прогрева (G8): его конец и инструменты не события шага — конец хода шага остаётся
   * прежним, напоминание и суд `next` пинга не видят.
   */
  warming?: boolean;
}
