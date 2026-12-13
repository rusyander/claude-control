import type {
  LearnedKey,
  LearnedRaise,
  LearnedRaiseQuery,
  LoweringState,
  StepClass,
  WindowDecision,
  WindowVerdict,
} from '@agentdeck/contracts/core/economy';
import type { RiskTier, WorkKind } from '@agentdeck/contracts/core/risk';
import type { LoweringOutcome, LoweringQuery } from './learned/learned.types.ts';
import type {
  Capability,
  CapabilityClass,
  CapabilityFacts,
  CapabilityRow,
  DelegationDecision,
} from '@agentdeck/contracts/core/capability';
import type { JournalDataV1 } from '@agentdeck/contracts/core/journal';
import type { LeadRole, PlanFloor, RoleRow, TaskClass } from '@agentdeck/contracts/core/lead';
import type { RefusalCode } from '@agentdeck/contracts/core/routes';
import type { ModelTier, StepDef } from '@agentdeck/contracts/core/scenario';
import type { RouteRegistry } from '../routes/registry.ts';

export type AllowedRoute = JournalDataV1['task.created']['allowedRoutes'][number];

/** Строка правки из свёртки (`state.overrides`): номер строки решает «последняя побеждает». */
export type OverrideRow = { seq: number } & Omit<JournalDataV1['override.set'], 'cmdId'>;

/**
 * Лестница переходника — факт переходника (P108: имена здесь не пишутся, приходят данными):
 * модели от слабой к сильной (точные id или семейства-префиксы) и уровни усилия от низкого к
 * высокому. Нет лестницы — понизить и сравнить нечем, решение называет это.
 */
export interface TierLadder {
  models: readonly string[];
  /**
   * Другие имена ступени `models[i]` (приставки полных id при алиасе ступени): ранг тот же,
   * понижение ставит имя из `models`. Нет — ступень узнаётся только своим именем.
   */
  aliases?: readonly (readonly string[])[];
  efforts: readonly string[];
  /**
   * Потолок автоматики переходника (`CliRunFacts.autoCeiling`, этап 11 D7): эскалация и подъём по
   * обучению выше не поднимают. Нет — модель сама не поднимается, только усилие.
   */
  autoCeiling?: string;
  /**
   * Пол шага плана (P213, `planFloorOf` фактов CLI): модель по выбору `standard`/`strongest`
   * (`null` — ступеней нет, модель CLI) и усилие (высшее, которое ядро выбирает само). Нет — у
   * переходника пола нет.
   */
  planFloor?: TierPlanFloor;
}

export interface TierPlanFloor {
  standard: string | null;
  strongest: string | null;
  effort: string | null;
}

/** Ступень лестницы: модель и усилие (`null` — по умолчанию CLI). */
export interface TierRung {
  model: string | null;
  effort: string | null;
}

/** Почему прошлая попытка шага провалилась (этап 11, D21): красная проверка или пониженная модель. */
export interface EscalationCause {
  /** Шаг прошлой попытки. */
  stepId: string;
  /** Строка журнала, где провал виден (`check.result` красной проверки или `step.ended`). */
  seq: number;
  /** Запись вывода проверки — из неё вводная берёт отрывок провала (F); нет — `null`. */
  recordId: string | null;
  /**
   * `delegated-failure` (этап 18, §3.5): прошлую попытку вёл делегат, и она покраснела на любой
   * ступени проверки или кончилась без исхода — повтор идёт на D на верхнем выборе, не ступенью вверх.
   */
  why: 'red-check' | 'lowered-failure' | 'delegated-failure';
}

/** Прошлая попытка того же шага провалилась: эта идёт на ступень выше (до потолка автоматики). */
export interface TierEscalation {
  cause: EscalationCause;
  /** Ступень, на которой шла прошлая попытка. */
  from: TierRung;
}

/** Автор шага, который ревьюер проверяет: ревьюер не слабее (P35). */
export interface TierAuthor {
  adapter: string;
  model: string | null;
  effort: string | null;
  /** Маршрут автора; нет — неизвестен. */
  route?: AllowedRoute['route'];
  /** Работу писал делегат (этап 18): пол ревьюера — класс автора, а не его ступень (§3.6, S7). */
  delegated?: boolean;
}

export interface TierInput {
  taskId: string;
  unitId: string | null;
  /** id шага в журнале; `null` — шаг ещё не начат (выбор на его старте). */
  stepId: string | null;
  stepModel: StepDef['model'];
  /** Разрешённый набор задачи (`task.created.allowedRoutes`). */
  allowed: readonly AllowedRoute[];
  /** Потолок задачи (`task.created.modelCeiling`). */
  ceiling: string | null;
  overrides: readonly OverrideRow[];
  /** Вид шага: поднять усилие можно только плану, разбиению и исследованию. Нет — без подъёма. */
  stepKind?: string;
  /** Проверки шага: понижение только под теми же проверками (`mid` не `none`). */
  stepChecks?: StepDef['checks'];
  /** Лестницы по id переходника. */
  ladders?: Readonly<Record<string, TierLadder>>;
  /** Только для ревью: чья работа проверяется. */
  author?: TierAuthor | null;
  /** Шаг этой задачи уже падал на пониженной модели — повтор идёт на потолке. */
  lowerFailedHere?: boolean;
  /** Роль ведущего шага (P138); нет — роли нет (шаг без сессии, чат). */
  role?: LeadRole | null;
  /**
   * Строка роли действующих настроек ведущего (D7, `economy/lead-settings`): заменяет уровень и
   * усилие сценария; модель строки — выбор человека. `source` — откуда строка (умолчания машины
   * считаются профилем). Нет — решает уровень сценария.
   */
  roleRow?: { row: RoleRow; source: 'profile' | 'project' } | null;
  /** Прошлая попытка шага провалилась — ступень вверх (D21). */
  escalation?: TierEscalation | null;
  /** Выученный подъём ключа (F1, `economy/learned` `promotionOf`); нет — без подъёма. */
  learnedRaise?: (query: LearnedRaiseQuery) => LearnedRaise | null;
  /** Ключ репозитория единицы — часть ключа обучения. */
  project?: string | null;
  /** Класс задачи — запасной ключ обучения (backoff). */
  taskClass?: TaskClass | null;
  /**
   * Вердикты окна по маршрутам (`economy/window`): маршрут, на котором шаг этого класса ждёт
   * (`routeWait`: отказ, исчерпание, офлайн; `held` — только откладываемые классы), выбор пропускает.
   */
  windows?: readonly WindowDecision[];
  /** Класс шага для таблицы окна (`stepClassOf` суда `next`); нет — `work`, самый осторожный. */
  stepClass?: StepClass;
  /** «Платный при отказе» этой задачи (`task.created.paidOnRefusal`, нет — выключено, P117). */
  paidOnRefusal?: boolean;
  /**
   * У задачи уже шла сессия (≥ 1 `session.started`, P169): маршрут, модель и CLI из-за окна не
   * меняются — плановый маршрут ждёт, другие годные только предлагаются человеку. Нет — выбор на
   * запуске внутри набора, как раньше.
   */
  started?: boolean;
  /**
   * Маршрут последней сессии начатой задачи (`session.started`): он и есть плановый — окно, отказавшее
   * на запуске, уже выбрало его, и после запуска окно его не меняет (P169). Нет — выбор без окон.
   */
  startedOn?: { adapter: string; route: { kind: string; id: string } };
  /** Реестр маршрутов: маршрут набора, которого реестр не знает, не выбирается. */
  registry?: Pick<RouteRegistry, 'ofKind' | 'require'>;
  /**
   * Модели, которые маршрут обслуживает (`route.read.models`, книга `bootstrap/route-windows.ts`):
   * вариант клика `model:<id>` предлагается, только если маршрут её несёт. `null` или нет поля —
   * неизвестно, вариант по шаблону набора остаётся (судить не с чем).
   */
  servedModels?: (routeId: string) => readonly string[] | null;
  /**
   * Переходник, на котором шаг не идёт (этап 12, второе ревью P185): CLI первого ревьюера — то же
   * изменение смотрит другое семейство моделей. Маршруты этого переходника выбор пропускает и
   * называет; других в наборе нет — отказ с причиной. Нет поля — переходник не исключён.
   */
  avoidAdapter?: string;
  /**
   * План-кандидат слияния (этап 18, P229a): слот и тройка его планировщика. Шаг берёт только её и
   * только по роли `plan`; прочие тройки названы, тройка вне набора — отказ с номером слота. Нет
   * поля — шаг не кандидат. `unnamed` — модели слоту не назвать (`tier-fusion.ts`): тройка снята,
   * отказ называет причину и путь к исправлению; `unread` — причина в том, что список моделей
   * маршрута ещё не прочитан (отказ получает признак `modelsUnread`).
   */
  fusionSlot?: { slot: number; route: AllowedRoute; unnamed?: string; unread?: true };
  /**
   * Пол шага плана (P213): только у шага роли `plan` задачи, чей `task.created` несёт закреплённый
   * пол. Нет — пола нет (старые журналы, шаги других ролей), выбор прежний байт-в-байт.
   */
  planFloor?: { choice: PlanFloor };
  /**
   * Провайдер по умолчанию задачи (`task.created.defaultAdapter`, этап 18, §3.4): роли ведущего не
   * уходят с него, чужая тройка без `roles` — только второе ревью (`route-grants.ts`). Нет —
   * задача до этапа 18, роли не ограничены, выбор прежний байт-в-байт.
   */
  defaultAdapter?: string;
  /**
   * Факты способности по id переходника (`CliAdapter.capability`, сборка `capabilitiesOf`) — данными: решение ревью между
   * разными CLI называет классы автора и ревьюера (G6). Нет — классы не называются.
   */
  capabilities?: Readonly<Record<string, CapabilityFacts>>;
  /**
   * Классы, названные конфигом маршрута (`routes.localOwn.models[].capability`,
   * `localUser[].capabilities`, `stub[].capabilities`): id маршрута → модель → класс. Сильнее фактов
   * поставщика: модель локального сервера поставщику CLI неизвестна. Нет — классы только у поставщика.
   */
  routeCapabilities?: Readonly<Record<string, Readonly<Record<string, CapabilityClass>>>>;
  /** Строки классов человека (`lead.delegation.capabilities`, уровень 2). */
  machineCapabilities?: readonly CapabilityRow[];
  /**
   * Вердикт суда `delegate` (этап 18, §3.3) для этого шага: `delegate` — шаг берёт делегата набора
   * (`tier-delegate.ts`), если годный есть; `keep` или нет поля — делегаты отложены, выбор прежний.
   */
  delegation?: DelegationDecision;
  /**
   * Маршруты с одним местом на карте (`local:own`), чьё место держит другая сессия сейчас (этап 18,
   * §3.10, S5): делегат на них пропускается, шаг берёт верхний выбор и не встаёт в очередь за
   * картой. Верхний выбор поле не трогает — задача только на своей модели ждёт место, как прежде.
   */
  busySlots?: readonly string[];
  /**
   * Пары `<adapter>@<route>`, которым судья `compat` отказывает при любой модели и политике задачи
   * (этап 18, P199/P230; сборка `delegateRefusalsOf`), → код отказа. Делегат на такой паре снят до
   * выбора и назван: сеанс на ней не стартовал бы. Нет поля — делегаты не сверяются с `compat`.
   */
  refusedBy?: Readonly<Record<string, RefusalCode>>;
  /**
   * Делегаты, разжалованные обучением для (проект, роль) куска (этап 18, §3.7, P201; сборка
   * `conductor/scenario/route-demotion.ts` над `delegateDemotionOf`): метка тройки набора
   * (`delegateLabelOf`) → причина. Такой делегат снят до суда `delegate` и выбора и назван;
   * выученное только снимает, никогда не возвращает снятое другим отбором. Нет поля — не судится.
   */
  demotedBy?: Readonly<Record<string, string>>;
  /**
   * Риск куска единицы (этап 18, ref B3/B4, P225; сборка `bootstrap/economy-wiring/risk-facts.ts`):
   * ступень и вид работы (`decideRisk`), полон ли договор куска (механика — всегда), разрешена ли
   * проба (не «Максимум качества»). Есть — понижение судит риск, выученное и руку единицы
   * (`tier-lowering.ts`), ревью R3 берёт верх усилия; нет — путь прежний байт в байт (P198).
   */
  risk?: TierRisk;
  /**
   * Исход ключа понижения по выученному (`loweringFor` над прочитанной таблицей; таблицы ещё нет —
   * холодный ключ). Нет порта — рука выученного не спрашивается, понижает только договор.
   */
  learnedLowering?: (query: LoweringQuery) => LoweringOutcome | null;
  /**
   * Что дорога отдаст сейчас на маршруте (ключ `roadKeyOf(адаптер, id маршрута)` из
   * `tier-lowering.ts`, вид `<адаптер>@<маршрут>` → версия CLI): ключ понижения, заработанный на
   * другой версии, идёт на испытание заново (`LoweringQuery.current`). Нет поля или маршрута —
   * сравнивать не с чем, счёт остаётся. `served` (модель, которую назовёт сеанс) проводка не
   * отдаёт: сейчас дорога сообщает только версию CLI.
   */
  roadFacts?: Readonly<Record<string, { served?: string | null; cliVersion?: string | null }>>;
}

/** Риск куска единицы на входе суда `tier` (этап 18, P225). */
export interface TierRisk {
  tier: RiskTier;
  workKind: WorkKind;
  /** R2 поставлен за незнание своих путей, а не за найденный риск. */
  unknown: boolean;
  /** Договор куска полон: механика — всегда, реализация — по спецификации своего куска плана. */
  contract: boolean;
  /** Проба понижения разрешена (профиль не «Максимум качества»). */
  probe: boolean;
}

/** Что понижение по риску сделало (этап 18, P225): состояние ключа, чем понижено, рука единицы. */
export interface TierLowering {
  /** Состояние ключа понижения; `null` — выученное не спрашивалось. */
  state: LoweringState | null;
  /** Чем понижено; `null` — шаг на потолке. */
  by: 'contract' | 'probe' | 'lowered-default' | null;
  /** Единица — рука пробы ключа `probing`. */
  probe: boolean;
  /** Единица — удержание на потолке ключа `lowered-default`. */
  holdout: boolean;
}

/** Что сделало делегирование в решении `tier` (этап 18, §3.12). */
export interface TierDelegation {
  verdict: DelegationDecision['verdict'];
  /** Шаг отдан делегату. */
  delegated: boolean;
  /** Тройка делегата (`adapter/route/pattern`); `null` — не отдан. */
  route: string | null;
  model: string | null;
  capability: Capability | null;
  floor: CapabilityClass;
  /** Верхний выбор D — то, что шаг стоил бы без делегата (счёт экономии, повтор после возврата). */
  top: { adapter: string; route: string; model: string | null; effort: string | null };
}

/** Откуда взялось значение — для строки решения и экрана задачи. */
export type PickSource =
  | 'override-step'
  | 'override-unit'
  | 'override-task'
  | 'ceiling'
  | 'route'
  | 'step'
  | 'cli-default'
  /** Уровень сценария сдвинул значение (понижение механики, подъём усилия плана). */
  | 'tier'
  /** Ревьюер поднят до автора (P35). */
  | 'author'
  /** Модель обязательного контура по умолчанию — шлюзу никто не назвал модель (s10 G7). */
  | 'contour'
  /** Строка роли профиля ведения (или умолчаний машины). */
  | 'profile'
  /** Строка роли из правки проекта. */
  | 'project'
  /** Ступень вверх после провала прошлой попытки (D21). */
  | 'escalation'
  /** Ступень вверх по выученному (F1). */
  | 'learned-promotion'
  /** Пол шага плана поднял модель или усилие (P213). */
  | 'plan-floor'
  /** Длинное окно на 99 % и выше: ступень ниже на том же CLI и маршруте (P214). */
  | 'window-step-down'
  /** Шаг отдан делегату по вердикту `delegate` (этап 18): маршрут и модель — делегата. */
  | 'delegate';

/** Что последним решило ступень роли: профиль, проект, сценарий, эскалация, обучение, человек. */
export type RoleSource =
  | 'profile'
  | 'project'
  | 'scenario'
  | 'escalation'
  | 'learned-promotion'
  | 'human';

/** Что сделал уровень сценария на деле. */
export type TierApplied = 'ceiling' | 'raised' | 'lowered';

/** Выбор внутри `decideTier`, который сдвигают уровень, обучение, эскалация и ревьюер. */
export interface TierPick {
  route: AllowedRoute;
  model: string | null;
  modelSource: PickSource;
  effort: string | null;
  effortSource: PickSource;
  applied: TierApplied;
  warnings: string[];
  /** Модель назвал человек (правка или строка роли): уровень и подъёмы её не трогают. */
  modelHuman: boolean;
  /** Усилие назвал человек (правка): подъёмы его не трогают. */
  effortHuman: boolean;
}

export interface TierSkip {
  route: AllowedRoute;
  verdict: WindowVerdict;
}

interface TierCommon {
  /** Маршруты шага вне разрешённого набора или вне реестра: названы, не использованы. */
  dropped: AllowedRoute[];
  /** Маршруты, на которых шаг этого класса ждёт окно (вердикт — первой держащей пары). */
  skipped: TierSkip[];
  /** Другие годные маршруты набора по порядку цены (P110): кандидаты подмены, не выбор. */
  alternatives: AllowedRoute[];
  /** Решение принято для начатой задачи (P169): окно маршрут не двигает. */
  started?: boolean;
  /**
   * Только отказ начатой задачи (P169): плановый маршрут, который ждёт окно, — шаг ждёт его, а не
   * первый пропущенный маршрут набора.
   */
  waits?: TierSkip;
  /**
   * Только отказ начатой задачи: что человек может выбрать кликом — `cli:<переходник>` другого CLI
   * набора и `model:<id>` модели, которую несёт только другой маршрут того же CLI. Платный маршрут
   * — только при «платном при отказе» этой задачи (P117).
   */
  offers?: string[];
  /**
   * Только отказ ревью (этап 18, P196): ни один ревьюер на маршруте шага не достаёт класса
   * способности автора. Второе ревью по нему пропускается с причиной (суд `next`), а не падает.
   */
  reviewerClass?: true;
  /**
   * Только отказ пола ревьюера в пробе клика (этап 18): ревьюер на маршруте шага ниже автора —
   * класса или модели, которой маршрут не достаёт, — и любое ожидание ревью по этому полу (ступень
   * ниже по окну, «ступени ниже нет»). Имя шире одного отказа, смысл один: «клик сюда не даёт ревью».
   * У шага работы флага нет. По нему суд не предлагает клик, который к этому ведёт. Решение шага
   * поля не несёт — золотой корпус байт в байт (P198).
   */
  reviewerFloor?: true;
  reasons: string[];
  numbers: Record<string, number>;
  basis: 'modelled';
}

/** Что сделал пол плана (P213): выбор, модель и усилие пола, выбор до пола и сдвинул ли он. */
export interface TierPlanFloorOutcome {
  choice: PlanFloor;
  floor: string | null;
  effort: string | null;
  from: { model: string | null; effort: string | null };
  lifted: boolean;
  /** Модель пола не пускает ни один маршрут переходника — что взято вместо неё. */
  unavailable?: string;
  /** Ниже пола по выбору человека (правка или строка роли): кто и что. */
  humanBelow?: string;
}

export type TierDecision =
  | ({
      ok: true;
      adapter: string;
      route: AllowedRoute['route'];
      modelPattern: string;
      /** `null` — модель по умолчанию CLI в пределах шаблона «*». */
      model: string | null;
      effort: string | null;
      sources: { adapter: PickSource; model: PickSource; effort: PickSource };
      /** Уровень сценария, как его просили, и что из него вышло. */
      asked: ModelTier;
      applied: TierApplied;
      /** Одно предупреждение «ревьюер слабее автора» при правке человека (P35). */
      warnings: string[];
      /** Правка человека — выбор не учит выученное (03 §Economy «tagged out of learning»). */
      learning: 'counted' | 'override';
      /** Роль шага (P138); `null` — роли нет. */
      role: LeadRole | null;
      roleSource: RoleSource;
      /** Ступень вверх после провала: причина и упёрлась ли в потолок. */
      escalation: { cause: EscalationCause; atCeiling: boolean } | null;
      /** Подъём по обучению: на сколько ступеней и образцы-доказательства. */
      promotion: { rungs: number; evidence: string[] } | null;
      /** Ключ обучения базового выбора (до подъёмов): по нему образцы копятся и читаются. */
      learnedKey: LearnedKey | null;
      /** Пол шага плана (P213): только у шага с полом — что было до него и что вышло. */
      planFloor?: TierPlanFloorOutcome;
      /** Ступень ниже из-за длинного окна (P214): окно и сдвиг модели. */
      stepDown?: { window: string; from: string | null; to: string };
      /** Делегирование (этап 18): только у шага с вердиктом суда `delegate`. */
      delegation?: TierDelegation;
      /** Риск куска (этап 18, P225): только у входа с риском; по нему выученное ключует пробы. */
      risk?: { tier: RiskTier; workKind: WorkKind };
      /** Понижение по риску: только когда суд его судил (уровень механики или проба S, B7). */
      lowering?: TierLowering;
    } & TierCommon)
  | ({
      ok: false;
      /**
       * Отказ слота слияния только потому, что список моделей маршрута слота ещё не прочитан
       * (`servedModels` отдал `null`): исполнитель такой отказ не пишет, а ждёт чтения (F-137).
       * Текст причины для человека, признак для исполнителя — формулировку можно менять.
       */
      modelsUnread?: true;
    } & TierCommon);
