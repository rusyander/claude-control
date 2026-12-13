import type { Dialect, LoginKind } from '@agentdeck/providers/types';
import type { Capability } from './capability.ts';
import type { Fact, UnknownAction } from './facts.ts';
import type { LeadRole } from './lead.ts';
import type { CREDENTIAL_KINDS, LIMIT_KINDS, RESOURCE_KINDS, ROUTE_KINDS } from './journal-data.ts';

/**
 * Шов «переходник × маршрут» (спецификация 11 R:PR-03, R:PR-05; 03 §CLI adapter). Здесь только
 * ТИПЫ и закрытый список кодов отказа: `apps/core/src/adapters/` и `apps/core/src/routes/` оба
 * берут их отсюда и потому не импортируют друг друга (00 §Parts, P108).
 *
 * Имена — непрозрачные строки, сверяемые с реестрами в рантайме: ни id CLI, ни id маршрута, ни
 * имени модели перечислением здесь нет (владелец, 28.10). Вид маршрута — структурный список из
 * пяти строк таблицы 11 §Two axes (`ROUTE_KINDS`), не имена провайдеров.
 *
 * `Dialect` и `LoginKind` — из фактов запуска CLI (`@agentdeck/providers`, спецификация 11 C2):
 * одно объявление на всех, импорт только типов — стирается при запуске strip-types.
 */

export type { Dialect, LoginKind };

export type RouteKind = (typeof ROUTE_KINDS)[number];
export type CredentialKind = (typeof CREDENTIAL_KINDS)[number];
export type LimitKind = (typeof LIMIT_KINDS)[number];
export type ResourceKind = (typeof RESOURCE_KINDS)[number];

/** `cli-login:<adapter>`, `api-key:<vendor|endpoint>`, `local:own`, `local:user:<host>`, `gateway:<id>`, `stub:<script>`. */
export type RouteId = string;
export type AdapterId = string;
export type ModelId = string;

// ── Возможности маршрута ──────────────────────────────────────────────────────────────

/**
 * Как сеанс доходит до маршрута: собственным входом ОДНОГО CLI (без адреса — 11 §Hop chain:
 * привязка адреса есть у всех маршрутов, кроме `cli-login`) или адресом, привязанным на сеанс.
 */
export type RouteBinding = { via: 'cli-login'; adapter: AdapterId } | { via: 'endpoint' };

export interface RouteCaps {
  /** Диалекты на входе маршрута (11 R:PR-03). Пусто у `cli-login`: провод выбирает сам CLI. */
  dialects: Dialect[];
  tools: boolean;
  images: boolean;
  streaming: boolean;
  /** Тело запроса разбирается DLP-звеном (11 R:PR-02). */
  maskable: boolean;
  /** Работает без интернета (P77 в 11 R:PR-06). */
  offline: boolean;
  binding: RouteBinding;
  /**
   * Пределы, которые CLI обязан знать (окно, сроки, простой — локальный сервер, 11 R:PR-04).
   * Нет канала у переходника → отказ `window_untellable`.
   */
  limitsToTell: boolean;
  /**
   * Возможности звена, которые маршрут просит (непрозрачные id, P108): непусто — сеанс идёт через
   * хост звеньев даже при прямом диалекте (локальный маршрут × Claude, 07:64). Нет — не просит.
   */
  hopFeatures?: string[];
  /**
   * Сколько сеансов маршрут ведёт одновременно (этап 11, P141): своя модель на машине — одно
   * место, распределитель не выдаёт второе. Нет — маршрут мест не ограничивает.
   */
  sessionCap?: number;
}

/**
 * Маршрут знает модель аренды только под её собственным именем (F-36): привязка переходника
 * направляет имена ступеней CLI (`sonnet`, `opus`) в модель аренды (`BoundEndpoint.aliasesToModel`),
 * а судья подагента считает их моделью сеанса. Возможность — по виду маршрута и по модели аренды
 * (11 §Two axes), не по имени провайдера:
 * - `local` — всегда: локальный сервер, свой или человека, ведёт ту модель, что ему отдана, а
 *   маршрутизатор llama-server ищет имя точно и на чужое отвечает 404;
 * - `api-key`, `gateway` — когда у модели аренды нет ранга на лестнице CLI (`leaseIsRung` ложно): адрес
 *   панели бывает локальным сервером на loopback (`api-key`), пресеты шлюза — llama.cpp, Ollama,
 *   vLLM, а звено шлюза отдаёт имя модели как есть (подмена картой — только при выборе модели
 *   сеанса), так что полное имя ступени дошло бы до сервера, который его не знает. Модель аренды —
 *   ступень (модель вендора CLI): вендор обслужит именно ту ступень, которую судья ранжирует;
 * - `cli-login` (адреса нет) и `stub` (подставной маршрут тестов) — никогда.
 */
export function aliasesToLeaseModel(kind: RouteKind, leaseIsRung: boolean): boolean {
  if (kind === 'local') return true;
  return (kind === 'api-key' || kind === 'gateway') && !leaseIsRung;
}

// ── Факты маршрута (01 §Facts, 11 таблица R:PR-03) ────────────────────────────────────

export type RouteFactName =
  | 'availability'
  | 'models'
  | 'limit'
  | 'price'
  | 'credential'
  | 'context';

/** Каждое чтение маршрута объявляет класс чтения и действие на `unknown` (01 §Facts, P111). */
export interface RouteFactDecl {
  fact: RouteFactName;
  /** Имя класса из реестра классов чтения ядра (`route.<fact>`). */
  readClass: string;
  onUnknown: UnknownAction;
}

/** `absent` — маршрута нет (сервер лёг, вход не выполнен); `startable` — `local:own` поднимется сам. */
export interface RouteAvailability {
  state: 'up' | 'startable';
}

/**
 * Откуда класс способности модели видит панель (этап 18, §5): `provider` — факт поставщика CLI,
 * `you` — назван человеком (конфиг маршрута или строка настройки машины), `project` — файл проекта
 * опустил класс, `learned` — обучение понизило (разжалован делегат), `none` — класс не назван.
 */
export const ROUTE_CLASS_SOURCES = ['provider', 'you', 'project', 'learned', 'none'] as const;
export type RouteClassSource = (typeof ROUTE_CLASS_SOURCES)[number];

/**
 * Класс способности модели маршрута и его источник (P201, P230). `why` — шаги разрешения класса
 * (английская проза ядра) и пометки, которые экран добавляет для строк, неприменимых к этому маршруту
 * (например, строка машины только для другого переходника); `projects` — проекты, чья строка настройки называет другой
 * класс этой модели (замена всей строки делегирования проектом, P203); `demoted` — причины
 * разжалования делегата обучением для пар (проект, роль) — тогда `source: 'learned'`, а класс
 * остаётся тем, что назван: суд `delegate` снимает маршрут для пары, а не меняет класс модели.
 */
export interface RouteModelClass {
  class: Capability;
  source: RouteClassSource;
  why: string[];
  projects?: { repoKey: string; class: Capability }[];
  demoted?: RouteModelDemotion[];
}

/**
 * Одно разжалование делегата обучением: `why` — строка суда дословно; `basis` — на чём суд держится:
 * `route` — собственные пробы модели на маршруте, `capability` — пробы моделей того же класса (у
 * холодной модели своих проб мало). От основания зависит, какие ключи сбрасывать, чтобы вернуть модель.
 */
export interface RouteModelDemotion {
  why: string;
  basis: 'route' | 'capability';
  /**
   * Охват, в котором суд разжаловал (F-174): проект и роль ключа обучения. Суд снимает делегата
   * только для этой пары — в другом проекте или другой роли модель куски получает. Нет — ответ
   * ядра старше этого поля: охват не назван.
   */
  project?: string;
  role?: LeadRole;
}

export interface RouteModel {
  id: ModelId;
  sizeBytes?: number;
  contextTokens?: number;
  tools?: boolean;
  images?: boolean;
  /** Этап 18: класс способности для экрана маршрутов; нет — ядро класс не разрешало. */
  capability?: RouteModelClass;
}

export type RouteLimit =
  | { kind: 'window'; source: 'in-band-event' | 'unknown' }
  | { kind: 'rate' }
  | { kind: 'budget'; exhaustedAt?: number }
  | { kind: 'slot'; slots: number }
  | { kind: 'none' };

/** Цена: деньги — только по таблице; подписка — единицы окна, локальная — время карты (11 R:PR-06). */
export type RoutePrice =
  | { unit: 'money'; source: string }
  | { unit: 'window' }
  | { unit: 'gpu-time' }
  | { unit: 'none' };

/** Доступ — только НАЛИЧИЕ и вид; значение никогда (11 §Policy, P111). */
export interface RouteCredential {
  kind: CredentialKind;
  present: boolean;
}

export interface RouteFactReaders {
  availability(): Promise<Fact<RouteAvailability>>;
  models(): Promise<Fact<RouteModel[]>>;
  limit(): Promise<Fact<RouteLimit>>;
  price(model: ModelId): Promise<Fact<RoutePrice>>;
  credential(): Promise<Fact<RouteCredential>>;
  context(model: ModelId): Promise<Fact<number>>;
}

// ── Аренда, адрес, ресурсы ────────────────────────────────────────────────────────────

/**
 * Ссылка на доступ: значение разрешает пускатель при запуске (03 §Launcher), в памяти ядра его
 * нет. `hop-injected` — заглушка сеанса, настоящий ключ подставляет звено.
 */
export type KeyRef =
  | { kind: 'panel-store'; name: string }
  | { kind: 'env'; name: string }
  | { kind: 'hop-injected'; tag: string };

export interface RouteEndpoint {
  /**
   * Origin сервера (`http://127.0.0.1:<port>`) без пути: путь диалекта (`/v1` и т. п.)
   * добавляет привязка переходника — так, как его ждёт канал этого CLI.
   */
  baseUrl: string;
  dialect: Dialect;
  keyRef: KeyRef | null;
  /**
   * Имя модели аренды у ЭТОГО сервера, если оно не совпадает с именем запроса: маршрутизатор
   * llama-server (сборка 11583) перечисляет `qwen3.8:27b` как `qwen3.8:27B` и ищет имя точно.
   * Только для провода — его получает CLI сеанса; журнал, траты и каталог держат имя запроса.
   * Нет — сервер знает модель под именем запроса.
   */
  model?: string;
}

export interface RouteAcquireSpec {
  taskId: string;
  sessionId?: string;
  /**
   * `null` — модель выбирает сам CLI (оценка без потолка). Годится только входу CLI; маршрут,
   * которому нужна модель в адресе, отказывает `model_absent`, называя себя (`modelRequired`).
   */
  model: ModelId | null;
  /** Диалект входа, выбранный совместимостью (`direct` — канал, `via-gateway` — `to`); нет — первый из возможностей. */
  dialect?: Dialect;
  /** Когда освобождать ресурсы аренды (01 §Resources); по умолчанию `task-end`. */
  release?: ResourceRelease;
  /** Ожидание слота и запуск прерываемы (`AbortSignal`; контракты без типов DOM и node). */
  signal?: AbortLike;
  /**
   * Не вставать в очередь слота: место занято — отказ `local_slot_busy` сразу (F-118). Для сеанса
   * делегата: суд видел место свободным, а занять его успели позже — шаг уходит на провайдера по
   * умолчанию, а не ждёт карту. Маршрут без очереди слота флаг не читает.
   */
  noWait?: boolean;
}

export interface AbortLike {
  readonly aborted: boolean;
  /** Причина снятия (`AbortSignal.reason`); `CORE_STOP_ABORT` — ядро останавливается, задача живёт. */
  readonly reason?: unknown;
  addEventListener(type: 'abort', listener: () => void): void;
  removeEventListener(type: 'abort', listener: () => void): void;
}

/**
 * Причина снятия подготовки при остановке ядра (`stop('keep')`): задача не кончилась, её шаг
 * начнёт следующее ядро. Маршрут держит то, что следующему ядру нужно найти (место в очереди
 * слота), и не считает такое снятие отказом от ожидания.
 */
export const CORE_STOP_ABORT = 'core-stop';

/** Снятие пришло от остановки ядра, а не от конца или отмены задачи. */
export function isCoreStop(signal: AbortLike | undefined): boolean {
  return signal?.aborted === true && signal.reason === CORE_STOP_ABORT;
}

export type ResourceRelease = 'step-end' | 'unit-end' | 'task-end' | { keep: string };

export interface RouteResource {
  rid: string;
  kind: ResourceKind;
  ref: string;
  release: ResourceRelease;
}

/**
 * Запись решения маршрута для журнала (`decision`, 01 §Facts): какие факты взяты и с каким
 * исходом, числа и причины. Маршрут журнала не знает — пишет дирижёр через `RouteRecorder`.
 */
export interface RouteDecisionRecord {
  /**
   * С фазы 5 и решения экономики. Замена (P46) — решение класса того, кто заменил: модель и
   * маршрут — `tier`, порт звена — `endpoint`; отдельного класса «замена» в реестре нет.
   */
  class: 'fit' | 'compat' | 'slot-wait' | 'endpoint' | 'tier' | 'continuation' | 'window';
  facts: { readClass: string; kind: 'value' | 'absent' | 'unknown' }[];
  numbers: Record<string, number>;
  reasons: string[];
  output: unknown;
  /**
   * Есть — решение ставит задачу перед человеком (факт `unknown` после срока повторов, 01 §Facts):
   * что именно не доказано и почему. Фаза 2 на этом останавливается (как P130): задача ждёт.
   */
  humanPoint?: { subject: string; reason: string; readClass: string };
}

/**
 * Куда маршрут сообщает о своих действиях. Вызов ДО действия (решение подбора — до загрузки,
 * ресурс — сразу после создания) — порядок в журнале совпадает с порядком в мире.
 */
export interface RouteRecorder {
  decision(record: RouteDecisionRecord): void | Promise<void>;
  created(resource: RouteResource): void | Promise<void>;
  verified(rid: string, fact: string): void | Promise<void>;
  leak(rid: string, reason: string): void | Promise<void>;
  /** Сигнал маршрута человеку (строка `signal` журнала задачи); нет — сигнал не пишется. */
  signal?(record: RouteSignalRecord): void | Promise<void>;
}

/**
 * Сигналы, которые пишет сам маршрут: закрытый список (id из каталога ядра). `model-crashed` —
 * модель аренды своего сервера упала под живым маршрутизатором; деталь называет сбой и исход
 * перезагрузки на той же аренде. Предмет — имя модели запроса.
 */
export interface RouteSignalRecord {
  signal: 'model-crashed';
  severity: 'warn';
  subject: string;
  detail: string;
}

export interface RouteLease {
  leaseId: string;
  routeId: RouteId;
  /** `null` — аренда входа CLI под модель по умолчанию CLI (как `RouteAcquireSpec.model`). */
  model: ModelId | null;
  /** Ресурсы этой аренды в порядке создания; освобождаются в обратном. */
  resources: RouteResource[];
}

export interface ReleaseOutcome {
  verified: { rid: string; fact: string }[];
  leaks: { rid: string; reason: string }[];
}

export interface Route {
  kind: RouteKind;
  id: RouteId;
  caps: RouteCaps;
  facts: readonly RouteFactDecl[];
  read: RouteFactReaders;
  acquire(spec: RouteAcquireSpec, record: RouteRecorder): Promise<RouteLease>;
  /**
   * Адрес сервера аренды — только доказанно живого (F-73): процесс по личности (pid + старт) жив
   * и порт отвечает пробе здоровья. Иначе `null` и решение класса `endpoint` в журнал через
   * `record`: мёртвый сервер или номер, ушедший чужому процессу на том же порту, адреса не дают.
   * `null` у `cli-login` — адреса нет вовсе, CLI идёт своим входом (решения нет).
   * `signal` — снятая задача прерывает долгую подготовку адреса (перезагрузка упавшей модели).
   */
  endpoint(
    lease: RouteLease,
    record: RouteRecorder,
    signal?: AbortLike,
  ): Promise<RouteEndpoint | null>;
  release(lease: RouteLease, record: RouteRecorder): Promise<ReleaseOutcome>;
  /**
   * Чистая остановка ядра: освободить всё, что маршрут держит (свои аренды и вернувшиеся после
   * перезапуска). Есть только у маршрута, чьи процессы переживают крах ядра (заглушка, своя
   * модель); крах этот вызов не делает — серверы остаются для следующего ядра.
   */
  shutdown?(record: RouteRecorder): Promise<ReleaseOutcome>;
}

// ── Возможности переходника, которые читает совместимость (03, 11 R:PR-05) ─────────────

export interface AdapterChannelSummary {
  via: 'env' | 'argv' | 'file';
  dialect: Dialect;
  keyVar?: string;
  /** Настройка человека, при которой CLI не прочтёт наш адрес. */
  bypass?: { setting: string; requires?: string };
  /**
   * Канал пишется на ОДИН сеанс (окружение, argv, свой файл рядом с конфигом). `false` — только
   * правка общего файла человека: для ядра такой канал `unsupported` (11 R:PR-05).
   */
  perSession: boolean;
}

export interface AdapterCaps {
  resume: boolean;
  mcp: boolean;
  strictMcp: boolean;
  permissionTool: boolean;
  denyOverlay: boolean;
  preToolHooks: boolean;
  layerControl: boolean;
  /** `false` = атрибуции нет, ядро ставит каждую отправку в очередь (03). */
  attribution: boolean;
  stream: boolean;
  effort: boolean;
  images: boolean;
  subagents: boolean;
  /** Навыки человека включаются и выключаются по сеансу (06:115); нет случая — не объявлено. */
  skillControl: boolean;
  /**
   * Хук ядра и запреты держатся внутри подагента CLI (G5): `true`/`false` — доказано пробой,
   * `null` — не проверено (подагент тогда отказывается `subagent-unproven`, названо).
   */
  subagentHooks: boolean | null;
  login: LoginKind;
  /** В порядке предпочтения; пусто — только свой вход CLI. */
  channels: AdapterChannelSummary[];
  /** Событие окна подписки задокументировано (11 R:PR-06); нет — `unknown`, отказ читается в потоке. */
  windowEvent: boolean;
  /** Канал пределов локальной модели; `null` — не сказать (`window_untellable`). */
  limitsChannel: 'env' | 'settings-file' | null;
  /**
   * Этап 12 (P170): переходник узнаёт в ошибке хода текст своего CLI «войдите заново» и умеет
   * перечитать вход. `false`/нет — потеря входа идёт обычным путём сбоя хода.
   */
  loginLost?: boolean;
}

// ── Совместимость (11 R:PR-05) ────────────────────────────────────────────────────────

/** Закрытый список кодов отказа — надмножество сегодняшних причин пропуска (11 R:PR-05). */
export const REFUSAL_CODES = [
  'no_channel',
  'login_only',
  'bypass_setting',
  'dlp_opaque',
  'model_absent',
  'context_too_small',
  'window_untellable',
  'no_tools',
  'credential_absent',
  'route_unavailable',
  'not_allowed',
  /** Сервер человека (`local:user`) не ответил на пробу: ядро его не поднимает (этап 10). */
  'user_server_down',
  /** Переходник CLI зарегистрирован заготовкой: возможностей нет, запуск отказан (этап 10). */
  'adapter_not_built',
  /** У CLI нет ни хука до вызова, ни оверлея запретов — защиту ядра не поставить (03:60, P81). */
  'no_core_hook',
  /** Место карты своей модели занято, а запрос просил не ждать (`noWait`, сеанс делегата; F-118). */
  'local_slot_busy',
] as const;
export type RefusalCode = (typeof REFUSAL_CODES)[number];

export type FactState = 'value' | 'absent' | 'unknown';

export interface CompatAdapter {
  id: AdapterId;
  /** Защита ядра — хук до вызова или оверлей запретов; ни того ни другого — `no_core_hook`. */
  caps: Pick<AdapterCaps, 'login' | 'channels' | 'limitsChannel' | 'preToolHooks' | 'denyOverlay'>;
  /** Прочитанное переходником состояние настроек обхода по имени; нет записи — `unknown`. */
  bypassActive: Record<string, boolean | 'unknown'>;
  /** `false` — переходник-заготовка (этап 10): судья отказывает `adapter_not_built` первым. */
  built?: false;
}

export interface CompatRoute {
  id: RouteId;
  caps: RouteCaps;
  availability: {
    state: FactState;
    onUnknown: UnknownAction;
    /**
     * Проба маршрута назвала сервер человека лежащим (`local:user`, текст пробы): при `absent`
     * отказ `user_server_down` — поднять его может только человек. Нет — обычная недоступность.
     */
    downReason?: string;
  };
  /** `none` — маршруту доступ не нужен (своя модель, заглушка, вход CLI). */
  credential: FactState | 'none';
}

export interface ModelFacts {
  /** `null` — модель по умолчанию CLI: её выбирает сам CLI, ядро имени не знает. */
  id: ModelId | null;
  /** Маршрут отдаёт эту модель: `value` — да, `absent` — нет. */
  served: FactState;
  contextTokens?: number;
  tools?: boolean;
}

export interface AllowedTriple {
  adapter: AdapterId;
  route: RouteId;
  /** `*` — любой хвост; иначе точное совпадение. */
  modelPattern: string;
}

export interface CompatCandidate {
  adapter: CompatAdapter;
  route: CompatRoute;
  model: ModelFacts;
}

export interface CompatPolicy {
  allowed: readonly AllowedTriple[];
  dlp: { required: boolean; parses: readonly Dialect[] };
  /** Пары перевода, которые умеет звено шлюза (из его возможностей, не из имён). */
  translations: readonly { from: Dialect; to: Dialect }[];
  needsTools: boolean;
  minContextTokens?: number;
  /** Кандидаты внутри разрешённого набора: при отказе та же функция назовёт годных. */
  candidates?: readonly CompatCandidate[];
}

export interface CompatAlternative {
  adapter: AdapterId;
  route: RouteId;
  /** `null` — модель по умолчанию CLI (как `ModelFacts.id`). */
  model: ModelId | null;
  kind: 'direct' | 'via-gateway';
}

export type LoginChannel = { via: 'login' };

export type CompatDecision =
  | { kind: 'direct'; channel: AdapterChannelSummary | LoginChannel }
  | { kind: 'via-gateway'; channel: AdapterChannelSummary; from: Dialect; to: Dialect }
  | {
      kind: 'refused';
      code: RefusalCode;
      /** Только у `bypass_setting`: какая настройка мешает. */
      setting?: string;
      alternatives: CompatAlternative[];
    };

/** Имя из постановки (11 R:PR-05); класс решения в реестре — `CompatDecision` (P01). */
export type CompatResult = CompatDecision;
