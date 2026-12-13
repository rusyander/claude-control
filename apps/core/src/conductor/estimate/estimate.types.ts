import type { CoreConfig } from '@agentdeck/contracts/core/config';
import type { EstimateReply } from '@agentdeck/contracts/core/estimate';
import type { LeadSection } from '@agentdeck/contracts/core/lead';
import type { UserLayerInventory, UserLayerReport } from '@agentdeck/contracts/core/user-layer';
import type { LayerText } from '../lint/launch-lint.ts';
import type { Fact } from '@agentdeck/contracts/core/facts';
import type { JournalDataV1 } from '@agentdeck/contracts/core/journal';
import type { StepDef } from '@agentdeck/contracts/core/scenario';
import type { HumanPointRaise } from '../run/run.types.ts';
import type { LiveTask } from '../../journal/resume.ts';
import type { LearnedTable } from '../../economy/learned/index.ts';
import type { TierLadder } from '../../economy/tier.types.ts';
import type { BasePin } from '../../platform/git/fetch.ts';
import type { WorkTreeOf } from '../../platform/git/common-dir.ts';
import type {
  AllowedRoute,
  PreflightInput,
  PreflightRepo,
  PreflightVerdict,
} from '../preflight/index.ts';
import type { SplitCapacity } from '../split-check/index.ts';

/**
 * Места сеансов машины (вне сеансов чата): `holders` держат место, `slotWaiters` ждут именно
 * места (не ёмкости маршрута) — они впереди нового сеанса в очереди распределителя.
 */
export interface SessionOccupancy {
  holders: number;
  slotWaiters: number;
}

/**
 * Что оценке, делению и запуску даёт загрузка (G5, G6, P101): чтение git, пробы предпроверки,
 * подъём точки 10. Собирает её дирижёр (`conductor-wiring/split.ts`, одна на ядро) и отдаёт на
 * своей ручке; ручка `/v1/estimate` и команды берут её через порт `split()` среды команды
 * (`CommandEnv`, `RouteContext`) — не по пути задачи и не из глобальной привязки.
 */
export interface SplitEnv {
  /** Сборка ядра для `task.created.build`. */
  build: string;
  /** `<дом ядра>/scenarios` — библиотека сценариев человека (уровень 3). */
  libraryDir: string;
  /**
   * Разрешённые тройки новой задачи и уровень, откуда они (06 §Precedence); `repoKey` — проект
   * задачи (его правка делегирования, этап 18). `defaultAdapter` — провайдер по умолчанию D
   * (`task.created.defaultAdapter`); нет — роли троек не судятся (среды до этапа 18, стенды).
   */
  allowedRoutes(repoKey?: string | null): {
    routes: JournalDataV1['task.created']['allowedRoutes'];
    level: number;
    defaultAdapter?: string;
  };
  workTreeOf(path: string): Promise<Fact<WorkTreeOf>>;
  pinBase(repo: string, baseRef: string | null): Promise<Fact<BasePin>>;
  remotesOf(repo: string): Promise<Fact<string[]>>;
  /**
   * Предпроверка дорог (P101): машина, репозитории задачи, движок контейнеров и дороги сессии её
   * разрешённых троек (CLI, маршрут, MCP ядра, захват) — один прогон, один вердикт.
   */
  preflight(
    input: PreflightInput,
    repos: readonly PreflightRepo[],
    allowed: readonly AllowedRoute[],
  ): Promise<PreflightVerdict>;
  needsServices(
    repos: readonly { repoKey: string; path: string }[],
  ): Promise<PreflightInput['needsServices']>;
  /**
   * Выученное по прошлым задачам (зона E) для чисел оценки; нет — читается из дома ядра рядом с
   * каталогом задач. `null` — истории нет (оценка отвечает «no-history», не отказывает).
   */
  history?(): Promise<LearnedTable | null>;
  /**
   * Ёмкость для проверки деления: слоты и окно (фаза 5 — окно не моделируется). Этап 11: слоты —
   * действующая параллельность задачи (профиль, `sessionSlots`), если задача названа.
   */
  capacity(task?: LiveTask): SplitCapacity;
  /**
   * Занятость мест сеансов машины сейчас (этап 11, P141; ожидание места на оценке ведущего): по
   * файлам мест распределителя. Нет порта — распределитель не подключён, ожидание не оценивается.
   */
  sessionOccupancy?(): Fact<SessionOccupancy>;
  foldCase: boolean;
  /**
   * id проверок реестра репозитория (этап 11, договор плана ведущего): кусок плана с проверкой
   * вне реестра отказан. `null` — реестр не прочитан; нет порта — проверка куска не решается.
   */
  checksOf?(repo: { repoKey: string; path: string }): Promise<readonly string[] | null>;
  /** Точка 10 (G15) через единственный подъём зоны E. */
  raise(task: LiveTask, raise: HumanPointRaise): { kind: string };
  /**
   * Слой человека на экране запуска (этап 7, 07:23-24): опись CLI запуска, тексты слоя для линта,
   * режимы «просили / пойдёт» по возможностям переходника. Нет порта — слой не читали (хеш `null`,
   * причина названа); исключение порта — то же с его причиной, оценка не падает.
   */
  userLayer?(repos: readonly { repoKey: string; path: string }[]): Promise<LaunchLayer>;
  /**
   * Раздел `lead` настройки ядра — для режима моделей ревью новой задачи (D3: правка проекта и
   * умолчания машины). Нет порта — режим из профиля («смешанный»).
   */
  leadConfig?(): { section: LeadSection | undefined };
  /**
   * Лестницы переходников загрузки (P213): пол плана на каждом CLI набора задачи для ответа
   * оценки. Нет порта — пол назван без модели («модель CLI по умолчанию»).
   */
  ladders?(): Readonly<Record<string, TierLadder>>;
  /** Записи `grantRequired` конфига ядра (06:108-112); нет — грантов спрашивать не о чем. */
  grantRequired?(): readonly GrantRequiredRow[];
  /**
   * Книга окружения задачи (этап 10, F6): оценка с `session.env` кладёт сюда значения тела. Нет
   * книги — такая оценка отказывается (значения некуда положить, сеанс пошёл бы без них).
   */
  taskEnv?: { put(taskId: string, values: Readonly<Record<string, string>>): void };
  /**
   * Этап 12: сценарий без точки деления (проход по стенду, `browser-walk`) — соло сразу после
   * единицы 0, тем же решением деления и политикой запуска (`conductor/split/flow.ts`). Портом, не
   * импортом: деление само зовёт оценку (дочерние задачи), прямой импорт замкнул бы кольцо. Нет
   * порта — такая задача ждёт в `estimating`, как до этапа 12.
   */
  soloWithoutSplitPoint?(
    task: LiveTask,
    scenario: { id: string; steps: readonly StepDef[] },
  ): Promise<unknown>;
  /**
   * Этап 11 (W3-18): дочерние задачи XL — по задаче на часть деления, тем же путём оценки
   * (`conductor/split/children.ts`). Нет порта — XL делится единицами одной задачи.
   */
  childTasks?(
    parent: LiveTask,
    splitId: string,
    units: readonly JournalDataV1['split.proposed']['units'][number][],
    /** Имена этой волны (Q-2 s11: часть с зависимостями — после сданных зависимостей); нет — все. */
    only?: readonly string[],
  ): Promise<{
    taskIds: string[];
    problems: string[];
    /** Часть — местом (с 1) в `units`, не именем: имя пишет модель (`conductor/split/xl-wave.ts`). */
    children: { unit: number; taskId: string }[];
    refusedUnits: { unit: number; why: string }[];
  }>;
}

export type GrantRequiredRow = NonNullable<CoreConfig['grantRequired']>[number];

/** Что порт слоя отдаёт оценке: линт и отчёт собирает она сама (одна маска — маска журнала). */
export interface LaunchLayer {
  /** `null` — опись не прочитана (причина в `detail`). */
  inventory: UserLayerInventory | null;
  /** Тексты файлов слоя (инструкции, правила, навыки) — вход линта, пути те же, что в описи. */
  texts: readonly LayerText[];
  asked: UserLayerReport['asked'];
  ran: UserLayerReport['ran'];
  detail: string[];
}

/** Приколотый репозиторий задачи (корень, ключ, база после fetch). */
export interface PinnedRepoView {
  repoKey: string;
  path: string;
  /** Подпапка проекта в репозитории (git `--show-prefix`); нет — проект в вершине. */
  subPath?: string;
  sha: string;
  pin: Pick<BasePin, 'ref' | 'source' | 'note'>;
}

/**
 * Дополнения создающего к общему пути создания (`createTask`): оценка человека их не задаёт;
 * задача ответов ревьюерам (05:77) — ветку MR, строки причины и личность MR.
 */
export interface CreateSeed {
  /** Отказы по приколотой базе до создания задачи (пусто — создавать); названы, задачи нет. */
  checkPinned?(pinned: readonly PinnedRepoView[]): Promise<string[]>;
  /** Строки сразу за `task.created` (причина задачи — до любого отказа). */
  opened?(task: LiveTask, cmdId: string): void;
  /** Ветка единицы 0 вместо своей `agentdeck/<id8>`. */
  branch?: string;
  /** Свои пути единицы 0 вместо `**` — часть деления XL (ребёнок); пусто или нет — `**`. */
  ownedPaths?: readonly string[];
  /**
   * Ссылка строки `base-pin` вместо той, что дал `pinBase` (ребёнок XL, Q-2 s11): база приколота
   * sha (голова зависимости или база родителя), а ветка базы на сервере — та, что у родителя;
   * `undefined` — своя.
   */
  pinRef?(repoKey: string): string | undefined;
  /**
   * Отказ сценария и упавшая предпроверка — 422 ДО создания, без задачи. Создающий без человека
   * (опрос форжа) повторит позже; провалившаяся задача на каждый круг копилась бы в списке.
   */
  refuseBeforeCreate?: boolean;
  /**
   * Поля `task.created` сверх оценки (ревью по ссылке, этап 10 F8): зовётся после `checkPinned`,
   * поэтому может нести то, что предпроверка базы узнала (общий предок MR). `launchPolicy` сильнее
   * поля оценки: `split` в `lead.alwaysAsk` ведущего — всегда `confirm` (D25).
   */
  created?(
    pinned: readonly PinnedRepoView[],
    /** Разрешённый набор задачи и D, как они ложатся в `task.created` (закрепление слияния по набору). */
    routes?: { routes: readonly AllowedRoute[]; defaultAdapter?: string },
  ): Partial<
    Pick<
      JournalDataV1['task.created'],
      | 'review'
      | 'lead'
      | 'launchPolicy'
      | 'groupId'
      | 'parentTaskId'
      // Этап 12: старт с доски (Z1) и чат перехвата (Z4) несут свой факт в `task.created`.
      | 'boardEntry'
      | 'takeoverOf'
      // Этап 12 (P162): носитель доработки называет дорабатываемую задачу.
      | 'reworkOf'
      // Этап 12 (P117): «платный при отказе» — только явное «да» человека записи доски.
      | 'paidOnRefusal'
      // Дочерняя задача XL наследует закреплённый режим ревью родителя (D3).
      | 'reviewMode'
      // …и закреплённый пол модели шага плана (P213).
      | 'planFloor'
      // …и потолок модели родителя (P11 этапа 13: дети шли выше выбранного человеком).
      | 'modelCeiling'
    >
  >;
  /** Строки после `unit.created` единицы 0 (ключ единицы уже известен). */
  afterUnitZero?(task: LiveTask, zero: JournalDataV1['unit.created'], cmdId: string): void;
}

/** Ответ ручки оценки: 202 — новая задача, 200 — повтор того же `cmdId`, 422 — задачи нет. */
export type EstimateOutcome =
  | { status: 200 | 202; reply: EstimateReply }
  | { status: 422; problems: string[] };

/** Строка предпроверки в ответе и в журнале (`signal preflight`, detail — JSON этого массива). */
export type PreflightRow = EstimateReply['preflight'][number];
