import { z } from 'zod';
import { pathStepSchema } from '../group-path.ts';
import {
  boardEntryDraftSchema,
  boardMoveShape,
  moveEntryIdsOk,
  movePresetOk,
  oneMoveTarget,
} from './board.ts';
import type { CapabilityClass } from './capability.ts';
import { commandProofSchema } from './commands.ts';
import { uuidv7 } from './ids.ts';
import type { LeadRole } from './lead.ts';
import type { CheckRecord, Profile } from './records.ts';
import type { FinalReport } from './report.ts';
import type {
  CredentialKind,
  RouteCaps,
  RouteKind,
  RouteLimit,
  RouteModel,
  RoutePrice,
} from './routes.ts';
import { scenarioSchema, type Scenario, type ScenarioRef } from './scenario.ts';
import type { ReportRef, TaskView } from './task-view.ts';

/**
 * Ручки ядра, которые видит панель (07:3-16, этап 9), — ОДИН список: прокси сервера регистрирует
 * по нему пересылку (`/api/core<path>` → `/v1<path>`), клиент панели строит по нему адреса. Ручка
 * не из списка до ядра через панель не доходит; новая ручка — строка здесь, а не код в прокси.
 */

export const CORE_PANEL_ROUTES = [
  { method: 'GET', path: '/health' },
  { method: 'GET', path: '/tasks' },
  { method: 'GET', path: '/tasks/:id' },
  // Поток событий задачи: прокси не копит тело и передаёт Last-Event-ID (возобновление ленты).
  { method: 'GET', path: '/tasks/:id/events', stream: true },
  // Вид сеанса чата (этап 10): с `?follow=1` — поток кадров `page`, прокси не копит тело и
  // передаёт Last-Event-ID (курсор `next`); без него — одна страница JSON.
  { method: 'GET', path: '/tasks/:id/sessions/:sid/stream', stream: true },
  { method: 'GET', path: '/tasks/:id/report' },
  // Проход по стенду (этап 12, P177): шаги `browse.step`, пробелы и спек записи — `WalkReply`.
  { method: 'GET', path: '/tasks/:id/walk' },
  // Проба сдачи копии единицы (s10 G16): тот же суд, что шаг публикации; читает `tests-cli delivery`.
  { method: 'GET', path: '/delivery' },
  { method: 'GET', path: '/routes' },
  // Серверы MCP человека по CLI (s10 p9): экран выбора; сам выбор пишется через `/config`.
  { method: 'GET', path: '/mcp-offers' },
  { method: 'GET', path: '/profiles/:repoKey' },
  { method: 'GET', path: '/records/:id' },
  { method: 'GET', path: '/scenarios' },
  { method: 'GET', path: '/scenarios/:ref' },
  { method: 'POST', path: '/scenarios' },
  // «Путь» старой группы → сценарий (этап 10, F1): только перевод, суд по токену чтения.
  { method: 'POST', path: '/scenarios/from-path' },
  { method: 'POST', path: '/estimate' },
  // Ревью MR по ссылке (этап 10, F8): открывает задачу `review-link@1` — строгий суд человека.
  { method: 'POST', path: '/review-link' },
  { method: 'GET', path: '/config' },
  { method: 'POST', path: '/config' },
  { method: 'GET', path: '/nonce' },
  { method: 'POST', path: '/commands' },
  // Перенос привязанных ключей телефона в устройства ядра (G9, F11): строгий суд человека.
  { method: 'POST', path: '/devices/adopt' },
  // Сброс ключа обучения (этап 11, P140, W3-16): только человек, тело `learnedResetBodySchema`.
  { method: 'POST', path: '/learned/reset' },
  // Дерево агентов задачи (этап 11, P148): узлы сеансов, субагентов и фоновых работ; узел —
  // подробно со страницами вызовов; поток — изменения дерева; выгрузка — всё дерево одним телом.
  { method: 'GET', path: '/tasks/:id/agents' },
  { method: 'GET', path: '/tasks/:id/agents/:nodeId' },
  { method: 'GET', path: '/tasks/:id/agents/stream', stream: true },
  { method: 'GET', path: '/tasks/:id/agents/export' },
  // Все агенты всех задач (этап 11): фильтры `agentsQuerySchema`.
  { method: 'GET', path: '/agents' },
  // Распределитель мест сеансов (этап 11, P145): места, очередь, кто кого ждёт.
  { method: 'GET', path: '/allocator' },
  // Работа локальных CLI вне задач (этап 11): снимок и поток.
  { method: 'GET', path: '/local/activity' },
  { method: 'GET', path: '/local/activity/stream', stream: true },
  // Доска задач (этап 12, P152, P159): карточки и записи; ход человека — `boardMoveBodySchema`.
  { method: 'GET', path: '/board' },
  { method: 'POST', path: '/board/move' },
  // Новые записи доски (этап 12): «В очередь» формы запуска и импорт — `boardEntriesBodySchema`.
  { method: 'POST', path: '/board/entries' },
  // Входящие (этап 12, D16, P167): поиск по источнику и записи из выбранного или из `/task` Telegram —
  // `inboxSearchQuerySchema`, `inboxCreateBodySchema` (`core/inbox`).
  { method: 'GET', path: '/inbox/search' },
  { method: 'POST', path: '/inbox' },
] as const satisfies readonly CorePanelRoute[];

export interface CorePanelRoute {
  method: 'GET' | 'POST';
  /** Путь без префикса: у ядра `/v1<path>`, у панели `/api/core<path>`. */
  path: string;
  stream?: boolean;
}

export const CORE_API_PREFIX = '/v1';
export const PANEL_CORE_PREFIX = '/api/core';

/**
 * Ядро шлёт `: ping` в поток событий задачи с этим шагом (прокси и мобильная сеть рвут молчащее
 * соединение); клиент панели по нему же судит, что поток умер молча. Одно число на обе стороны.
 */
export const SSE_PING_MS = 25_000;

/** Адрес ручки у панели с подставленными параметрами (`:id` → значение, кодируется). */
export function panelCorePath(path: string, params: Record<string, string> = {}): string {
  return (
    PANEL_CORE_PREFIX +
    path.replace(/:([A-Za-z]+)/g, (_, name: string) => {
      const value = params[name];
      if (value === undefined) throw new Error(`panelCorePath: no value for :${name} in ${path}`);
      return encodeURIComponent(value);
    })
  );
}

// ── Ответы ────────────────────────────────────────────────────────────────────────────

/**
 * Тело отказа любой ручки ядра: `code` машинный, `error` читает человек. Коды ручек этапа 9 —
 * списком: панель различает «нет записи», «отчёт подменён» и «не подключено», а не только статус.
 */
export const CORE_READ_ERROR_CODES = [
  'token-required',
  'not-implemented',
  'bad-id',
  'no-task',
  'no-record',
  'record-unreadable',
  'no-report',
  'report-tampered',
  'report-unreadable',
  'no-profile',
  'profile-unreadable',
  'bad-repo-key',
  'library-unreadable',
  'invalid-ref',
  'not-found',
  'bad-devices',
  'device-id-mismatch',
] as const;
export type CoreReadErrorCode = (typeof CORE_READ_ERROR_CODES)[number];

export interface CoreApiError {
  error: string;
  code: string;
  [extra: string]: unknown;
}

/** Окно маршрута в health (G7): вердикт пары «маршрут × вид предела», о которой есть факт. */
export interface WindowHealthRow {
  routeId: string;
  limitKind: 'window' | 'rate' | 'budget' | 'slot';
  verdict: string;
  resumeAt: number | null;
  usedPct: number | null;
  observedAt: number;
}

/**
 * Звенья пересылки (P131): сколько pid надзор записал и когда. `null` — у загрузки нет канала
 * надзора; `recordedAt: null` — канал есть, но сторож панели ещё ничего не записал. В обоих
 * случаях команда человека через панель у ядра — пир без доверия (нужна подпись устройства).
 */
export interface TrustedHopsHealth {
  count: number;
  recordedAt: number | null;
}

/** `GET /v1/health`. */
export interface HealthReply {
  ok: true;
  build: string;
  bootId: string;
  pid: number;
  startedAt: number;
  home: string;
  uptimeMs: number;
  liveTasks: number;
  queue: { commandsInFlight: number; commandsPending: number };
  window: { routes: WindowHealthRow[] };
  journalLagMs: number;
  trustedHops: TrustedHopsHealth | null;
}

/** Надзор не записал ни одного звена: команды человека через панель ядро не примет без подписи. */
export function hopsUnrecorded(hops: TrustedHopsHealth | null): boolean {
  return hops === null || hops.recordedAt === null || hops.count === 0;
}

/** Строка списка задач (`GET /v1/tasks`): журнал задачи, которой не прочесть, в список не входит. */
export interface TaskListItem {
  taskId: string;
  live: boolean;
  seq: number;
  state: TaskView['state'];
  ended: TaskView['ended'];
  title: string | null;
  /** Задача требует человека: журнал не открылся или сверка упала при загрузке. */
  attention: string | null;
  /**
   * Этап 11 (W3-18): группа задачи (`task.created.groupId`), в каждой строке списка. Фильтр
   * `?groupId=` отдаёт только пункты группы — дети XL несут группу родителя, но ищутся `?parentTaskId=`.
   */
  groupId?: string;
  /** Этап 11 (W3-18): дочерняя задача XL — её родитель (`task.created.parentTaskId`). */
  parentTaskId?: string;
  /** Этап 13: оценка ждёт окна лимита, оставаясь оценкой (свёртка `estimateWindow`); нет — не ждёт. */
  estimateWindow?: true;
}

export interface TasksReply {
  tasks: TaskListItem[];
}

/** `GET /v1/tasks/:id`: свёртка (сырой вид для отладки), живость и вид для панели. */
export interface TaskReply {
  task: unknown;
  live: boolean;
  view: TaskView;
}

/**
 * Маршрут моделей для панели (`GET /v1/routes`, 11 §Policy): только виды и наличие доступа,
 * значение — никогда (P111). Факт, который ядро не прочитало, — `null`, не догадка.
 */
export interface RouteView {
  id: string;
  kind: RouteKind;
  credential: { kind: CredentialKind; present: boolean } | null;
  /** Возможности маршрута из реестра (диалекты, инструменты, офлайн, привязка) — без доступа. */
  caps: RouteCaps;
  price: RoutePrice | null;
  limit: RouteLimit | null;
  models: RouteModel[] | null;
  /** Исчерпан (402): снимает только человек командой `clear-exhausted` (P122). */
  exhausted: boolean;
}

/**
 * Кольцо обучения по классу способности (этап 18, §5, P201): как идёт первый проход на модели
 * этого класса для (проект, роль) в последнем окне проб — по всем рукам (потолок, понижение,
 * делегат). Проба без класса в кольцо не входит; `inferred` — сколько проб в кольце получили класс
 * по нынешней таблице, а не из строки `tier`.
 */
export interface LearnedRing {
  project: string;
  role: LeadRole | null;
  capability: CapabilityClass;
  samples: number;
  passed: number;
  /** `null` — проб нет (кольцо пусто). */
  rate: number | null;
  arms: { ceiling: number; lowered: number; delegated: number };
  inferred: number;
}

export interface LearnedRingsReply {
  /** Размер окна последних проб (`FIRST_PASS_RING_MAX`). */
  window: number;
  rings: LearnedRing[];
}

export interface RoutesReply {
  routes: RouteView[];
  /** Этап 18: кольца обучения по классам; нет — обучение не подключено или таблица не прочитана. */
  rings?: LearnedRingsReply;
  /**
   * Провайдер по умолчанию D (этап 18, F-377): первый переходник реестра с входом CLI — его
   * собственный вход несёт все роли и делегатом не считается. `null` — входа CLI нет ни у кого.
   * Поля нет — ядро старше или реестр переходников не подключён: панель пишет «неизвестно».
   */
  defaultAdapter?: string | null;
}

/**
 * `GET /v1/mcp-offers` (этап 10, s10 p9): серверы MCP человека, которые предложил бы каждый CLI
 * ядра из СВОЕГО конфига (`adapter.mcpSource`), и виды шага, куда их можно выбрать. Выбор
 * человека живёт в `config.mcpPicks` (`/v1/config`), здесь только предложения. Слой пользователя:
 * файлы проекта CLI читает дорога при запуске, с доверием к репозиторию, — экран их не видит.
 * Значения `env` и заголовков не уходят никогда: только имя, область, файл и вид запуска.
 */
export interface McpOfferServer {
  id: string;
  scope: 'user' | 'project';
  /** Файл последней записи сервера по порядку CLI. */
  file: string;
  /** Запуск: процесс (`stdio`) или адрес (`remote`); не переносится — `null`, причина в `skipped`. */
  transport: 'stdio' | 'remote' | null;
  skipped?: string;
}

export interface McpOfferCli {
  cli: string;
  servers: McpOfferServer[];
  /** Файл есть, но не разобран — назван, а не «серверов нет». */
  unread: { file: string; reason: string }[];
}

export interface McpPickKind {
  kind: string;
  /** Вид берёт серверы человека: только чтения — нет (инструменты сервера не прочитаны, P73). */
  takesHuman: boolean;
  /** Нет выбора для вида — берутся все предложенные (чат панели, s10 p8). */
  allByDefault: boolean;
}

export interface McpOffersReply {
  kinds: McpPickKind[];
  /** CLI ядра с читателем конфига MCP; у прочих серверы человека не предлагаются вовсе. */
  clis: McpOfferCli[];
  /** CLI ядра без читателя: их сеанс получает только серверы ядра. */
  noReader: string[];
}

/** `GET /v1/records/:id`: запись проверки, на которой стоит вердикт (ссылка из ленты). */
export interface RecordReply {
  record: CheckRecord;
}

/** `GET /v1/profiles/:repoKey`: профиль репозитория ядра (04:45-52); нет профиля — 404. */
export interface ProfileReply {
  repoKey: string;
  profile: Profile;
}

/** `GET /v1/tasks/:id/report`: итоговый отчёт по ссылке из вида задачи (тело — артефакт). */
export interface ReportReply {
  taskId: string;
  ref: ReportRef;
  report: FinalReport;
}

/**
 * `POST /v1/scenarios`: новый сценарий в библиотеку — запись однократная (F6), суд полномочий
 * `save-scenario` строгий; доказательство — как у команды.
 */
export const saveScenarioBodySchema = z.strictObject({
  cmdId: uuidv7,
  scenario: scenarioSchema,
  proof: commandProofSchema,
});

export type SaveScenarioBody = z.infer<typeof saveScenarioBodySchema>;

/**
 * `POST /v1/board/move` (этап 12): ход человека на доске, суд полномочий `board-move`;
 * доказательство — как у команды. Ход вне разрешённых — 409 со списком разрешённых (P152).
 */
export const boardMoveBodySchema = z
  .strictObject({ ...boardMoveShape, proof: commandProofSchema })
  .refine(oneMoveTarget, { message: 'exactly one of entryId, taskId' })
  .refine(movePresetOk, { message: 'preset is set exactly on a set-preset move' })
  .refine(moveEntryIdsOk, {
    message:
      'entryIds is set exactly on a merge or group move of an entry, unique, without the entry itself',
  });
export type BoardMoveBody = z.infer<typeof boardMoveBodySchema>;

/**
 * `POST /v1/board/entries` (этап 12): человек кладёт записи во «Входящие» или сразу в очередь
 * (`queue` — доказательство старта = этот ход, P183); суд полномочий `board-move`, ключ повтора `cmdId`.
 */
export const boardEntriesBodySchema = z.strictObject({
  cmdId: uuidv7,
  to: z.enum(['inbox', 'queue']),
  entries: z.array(boardEntryDraftSchema).min(1).max(50),
  proof: commandProofSchema,
});
export type BoardEntriesBody = z.infer<typeof boardEntriesBodySchema>;

export interface ScenarioSaveReply {
  ref: ScenarioRef;
}

/**
 * `POST /v1/scenarios/from-path` (этап 10, F1): «Путь» старой группы панели → сценарий ядра той же
 * миграцией `fromPath` (P100), что у ядра. Только перевод: ничего не пишет и не запускает — человек
 * видит шаги и сохраняет их обычным `POST /v1/scenarios` (суд `save-scenario`). Поэтому суд — по
 * токену чтения, без доказательства человека.
 */
export const fromPathBodySchema = z.strictObject({
  /** id будущего сценария (slug библиотеки). */
  id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/),
  title: z.string().max(400),
  flow: z.enum(['conveyor', 'scenario']).optional(),
  path: z.object({ steps: z.array(pathStepSchema).max(200) }).optional(),
  /** Старый «Порядок работы» (`group.scenario.steps`) — у группы без «Пути». */
  legacy: z
    .object({
      steps: z.array(z.object({ title: z.string(), body: z.string(), gate: z.string() })).max(200),
    })
    .optional(),
  /** Язык панели: все заголовки шагов — на нём одном. Без него — русский, как у пресетов. */
  lang: z.enum(['ru', 'en']).optional(),
});

export type FromPathBody = z.infer<typeof fromPathBodySchema>;

export interface FromPathReply {
  /** `null` — есть проблемы: сценарий без части пути хуже отказа (P100). */
  scenario: Scenario | null;
  problems: string[];
  /** id шага «Пути» → id шага сценария. */
  ids: Record<string, string>;
}

/** `GET /v1/scenarios`: пресеты кода, их последние версии, библиотека человека и её сбои. */
export interface ScenariosReply {
  presets: readonly Scenario[];
  latestPresets: ScenarioRef[];
  library: Scenario[];
  /** Файлы библиотеки, которые не прочлись или не по схеме, — названы, не пропущены молча. */
  problems: { file: string; reason: string }[];
}

/** `GET /v1/scenarios/:ref`: сценарий и откуда он (пресет кода или библиотека человека). */
export interface ScenarioReply {
  scenario: Scenario;
  source: 'preset' | 'library';
}

/**
 * `POST /v1/devices/adopt` (G9, F11): ключи телефона в устройства ядра. Номер устройства обязан
 * выводиться из его ключа (иначе 422 `device-id-mismatch`); класс `adopt-devices` — строгий суд
 * человека, доказательство — как у команды.
 */
export const ADOPT_DEVICES_MAX = 32;
export const adoptDevicesBodySchema = z.strictObject({
  cmdId: uuidv7,
  /**
   * Номер машины панели (`~/.agentdeck/machine-id`, этап 10, Q5): телефон подписывает им, и ядро
   * принимает его своим номером в подписанном сообщении — иначе ни одна подпись телефона ядру не
   * годится. Переносится вместе со списком: устройства без номера, под который они подписывают,
   * бесполезны.
   */
  machineId: z.string().regex(/^[A-Za-z0-9-]{8,64}$/),
  devices: z
    .array(
      z.strictObject({
        id: z.string().regex(/^[0-9a-f]{16}$/),
        publicKey: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
        revokedAt: z.string().min(1).optional(),
      }),
    )
    .max(ADOPT_DEVICES_MAX),
  proof: commandProofSchema,
});
export type AdoptDevicesBody = z.infer<typeof adoptDevicesBodySchema>;

export interface AdoptDevicesReply {
  cmdId: string;
  /** Номер машины, которым ядро теперь проверяет подписи устройств. */
  machineId: string;
  adopted: string[];
  digest: string;
}
