import { z } from 'zod';
import { REVIEW_MODE_DEFAULT, REVIEW_MODES } from '../review-mode.ts';
import { capabilityClassSchema, capabilityRowSchema, type CapabilityClass } from './capability.ts';
import { registryId } from './ids.ts';
import { fusionSchema } from './fusion.ts';
import { DELEGATE_GRANT_ROLES, type ROUTE_KINDS } from './route-schema.ts';
import {
  LEAD_PROFILES,
  MODEL_TIERS,
  TASK_CLASSES,
  type LeadProfile,
  type TaskClass,
} from './scenario.ts';

/**
 * Ведущий задачи (этап 11, P135-P145): класс задачи, роли и их ступени, профиль ведения, карта
 * разведки. Модуль только читает `scenario.ts` и `ids.ts`: его читают `model-tools.ts` (карта
 * разведки, роль куска плана), `journal-data.ts` и `config.ts`, обратной ссылки быть не должно.
 * Ни одной модели здесь нет (P108): ступень — относительно лестницы переходника, модель — только
 * явный выбор человека.
 */

export { TASK_CLASSES, type TaskClass };

const line = (max: number) => z.string().min(1).max(max);
const nonNeg = z.number().int().nonnegative();
const pos = z.number().int().positive();

// ── класс задачи ──────────────────────────────────────────────────────────────────────────

/**
 * Записанные признаки, из которых класс считается чистой функцией (P135, без regex). `checkCovered`
 * `null` — покрытие проверками не прочитано (неизвестно, а не «нет»).
 */
export const classSignalsSchema = z.strictObject({
  files: nonNeg,
  units: nonNeg,
  crossUnitDeps: nonNeg,
  checkCovered: z.boolean().nullable(),
  /** Имена сработавших правил риска (маска пути + причина из разрешённой строки). */
  risk: z.array(line(100)).max(20),
  /** Пунктов источника (несколько задач трекера, пункты группы). */
  items: pos,
});
export type ClassSignals = z.infer<typeof classSignalsSchema>;

/** Кто поднял класс выше чистого расчёта: нет проверки — на класс вверх, модель — только вверх. */
export const CLASS_RAISE_CAUSES = ['no-check', 'model', 'human'] as const;
export type ClassRaiseCause = (typeof CLASS_RAISE_CAUSES)[number];

/**
 * Решение класса `classify` (модуль `conductor/classify`): итог `class`; `fromSignals` — чистый
 * расчёт по порогам; каждый подъём назван причиной. Понижает класс только человек (`human`).
 */
export interface TaskClassDecision {
  class: TaskClass;
  fromSignals: TaskClass;
  signals: ClassSignals;
  raised: { cause: ClassRaiseCause; from: TaskClass; to: TaskClass }[];
  /**
   * Модель предложила класс НИЖЕ расчёта — отказано (W2-8 `refusedLower`): что она предлагала.
   * `null` — модель ниже расчёта не предлагала. Понижает только человек.
   */
  refusedLower: { proposed: TaskClass } | null;
  reasons: string[];
}

/**
 * Границы класса (D5, W2-8): S — файлов ≤ `S.files` и единиц ≤ `S.units` (плюс покрыто проверкой и
 * без риска), M — ≤ `M.*` (и покрыто), XL — пунктов ≥ `XL.items` ИЛИ единиц ≥ `XL.units` со связями
 * между ними, иначе L. У L своей границы нет: L — всё, что выше M и не XL.
 */
const classBound = z.strictObject({ files: pos, units: pos });
export const classThresholdsSchema = z
  .strictObject({
    S: classBound,
    M: classBound,
    XL: z.strictObject({ items: z.number().int().min(2), units: pos }),
  })
  .refine((t) => t.S.files <= t.M.files && t.S.units <= t.M.units && t.M.units < t.XL.units, {
    message: 'class thresholds must grow from S to M, and XL units must exceed M units',
  });
export type ClassThresholds = z.infer<typeof classThresholdsSchema>;

export const CLASS_THRESHOLDS_DEFAULT: ClassThresholds = {
  S: { files: 3, units: 1 },
  M: { files: 10, units: 2 },
  XL: { items: 2, units: 5 },
};

// ── роли и ступени ────────────────────────────────────────────────────────────────────────

export const LEAD_ROLES = [
  'intake',
  'recon',
  'plan',
  'implement',
  'mechanical',
  'review',
  'integrate',
] as const;
export type LeadRole = (typeof LEAD_ROLES)[number];

/** Усилие, которое ядро не выбирает никогда (03:143): только правка человека в самом CLI. */
export const LEAD_EFFORT_NEVER = 'max';

/**
 * Строка роли (D7): ступень лестницы, а не модель. Усилие — непрозрачный id реестра, кроме `max`;
 * модель — только явный выбор человека. Ревьюер не слабее автора — это судит `economy/tier` по
 * лестнице, а не схема.
 */
export const roleRowSchema = z.strictObject({
  tier: z.enum(MODEL_TIERS),
  effort: registryId
    .refine((effort) => effort !== LEAD_EFFORT_NEVER, { message: 'effort max is never chosen' })
    .optional(),
  model: line(200).optional(),
});
export type RoleRow = z.infer<typeof roleRowSchema>;

export const roleTableSchema = z.partialRecord(z.enum(LEAD_ROLES), roleRowSchema);
export type RoleTable = z.infer<typeof roleTableSchema>;

// ── профиль ведения ───────────────────────────────────────────────────────────────────────

// Список живёт в `scenario.ts` (шаг сценария ограничивается профилем, `onlyProfile`); отсюда — тот же.
export { LEAD_PROFILES, type LeadProfile };
export const LEAD_PROFILE_DEFAULT: LeadProfile = 'balanced';

/**
 * Пол модели шага плана (P213): `standard` — сильная ступень CLI по умолчанию, `strongest` —
 * сильнейшая. Имён моделей здесь нет (P108): ступени объявляет `packages/providers`.
 */
export const PLAN_FLOORS = ['standard', 'strongest'] as const;
export type PlanFloor = (typeof PLAN_FLOORS)[number];
export const PLAN_FLOOR_DEFAULT: PlanFloor = 'standard';

/** Предел параллельных сеансов задач; машина сужает его `queue.sessionSlots` (P141). */
export const LEAD_PARALLELISM_MAX = 6;
/** Кольцо первых проходов ключа обучения (P140). */
export const FIRST_PASS_RING_MAX = 20;

/** Что ведущий спрашивает всегда, даже когда мог бы решить сам (D25). */
export const LEAD_ALWAYS_ASK = ['intake', 'classify', 'split'] as const;
export type LeadAlwaysAsk = (typeof LEAD_ALWAYS_ASK)[number];

export const promotionSchema = z
  .strictObject({
    /** Доля первых проходов, ниже которой ключ поднимается на ступень. */
    threshold: z.number().gt(0).max(1),
    window: z.number().int().min(1).max(FIRST_PASS_RING_MAX),
    minSamples: pos,
  })
  .refine((p) => p.minSamples <= p.window, {
    path: ['minSamples'],
    message: 'minSamples must fit in the window',
  });
export type Promotion = z.infer<typeof promotionSchema>;

export const PROMOTION_DEFAULT: Promotion = { threshold: 0.85, window: 20, minSamples: 8 };

/**
 * Выученное понижение с пробой (этап 18, ref §3.0 Q5, P224; развилки A3, F4, F6). `probe` — доля
 * единиц, которые ключ в `probing` понижает, по ступени риска; R2 и R3 здесь нет нарочно: их
 * пробная доля — ноль по построению (катастрофу статистикой не разрешить, ref Q1). `minClean` —
 * чистых пониженных проб подряд до `lowered-default` (n_min, ref A-2: 0.8^12 ≈ 6.9 %); `holdout` —
 * доля единиц, которые `lowered-default` держит на потолке; `autoFloor` — ниже этого класса
 * автоматика не понижает (F6: Haiku — только человек или потолок, поставленный человеком).
 *
 * Политика — постоянная `LOWERING_DEFAULT`, а не настройка: поля в настройках ведущего у неё нет, и
 * схемы разбора тоже (она не разбиралась нигде и была мёртвым кодом). Сделать её настройкой — решение
 * человека (поле `lowering` в `leadSettingsSchema`, уровни разрешения, справка), не заготовка.
 */
export interface Lowering {
  enabled: boolean;
  probe: { R0: number; R1: number };
  minClean: number;
  holdout: number;
  autoFloor: CapabilityClass;
}

/** A3: проба включена — R0 20 %, R1 10 %; 12 чистых; удержание 10 %; не ниже `strong`. */
export const LOWERING_DEFAULT: Lowering = {
  enabled: true,
  probe: { R0: 0.2, R1: 0.1 },
  minClean: 12,
  holdout: 0.1,
  autoFloor: 'strong',
};

// ── несколько провайдеров (этап 18) ───────────────────────────────────────────────────────

/**
 * Разрешение чужому CLI (§3.4): переходник, маршрут и модель (нет — любые его) и роли, которые он
 * может нести. Роли ведущего сюда не попадают по схеме (`DELEGATE_GRANT_ROLES`); `plan` тоже: план-
 * кандидат слияния планов разрешает свой список планировщиков (`lead.fusion`, P229).
 */
export const delegationAllowSchema = z.strictObject({
  adapter: registryId,
  route: registryId.optional(),
  model: z.string().min(1).max(200).optional(),
  roles: z
    .array(z.enum(DELEGATE_GRANT_ROLES))
    .min(1)
    .max(DELEGATE_GRANT_ROLES.length)
    .refine((roles) => new Set(roles).size === roles.length, { message: 'roles: no repeats' }),
});
export type DelegationAllow = z.infer<typeof delegationAllowSchema>;

/**
 * Почему маршрут строки (разрешение делегата, планировщик слияния) набор запуска не берёт: платный
 * (ключ API и шлюз входят в набор только живой командой `set-route`, подписка раньше платного) или
 * вход чужого CLI (`cli-login:qwen` у переходника `claude`).
 */
export type LaunchRowFault = 'paid-route' | 'foreign-login';

/**
 * Правило «годный маршрут строки» одно для ядра (`launch-routes`) и для экрана настроек: ядро
 * судит строку по виду маршрута в реестре, экран — по тому же виду из `GET /v1/routes`. Маршрут не
 * назван — вход самого CLI. Вид неизвестен (реестр маршрута не знает) — вопрос не этой функции.
 */
export function launchRowFault(
  adapter: string,
  routeId: string | undefined,
  kind: (typeof ROUTE_KINDS)[number] | undefined,
): LaunchRowFault | null {
  if (kind === 'api-key' || kind === 'gateway') return 'paid-route';
  if (kind === 'cli-login' && (routeId ?? `cli-login:${adapter}`) !== `cli-login:${adapter}`)
    return 'foreign-login';
  return null;
}

/**
 * Делегирование куска другому CLI (этап 18, §3.3): выключено по умолчанию; когда включено, кусок
 * отдаёт суд `delegate` (`economy/delegate`) на шагах после деления, чья роль — механика или
 * реализация. `enabled` — главный выключатель (только уровень 2 — машина и проект — его включает);
 * `implement` — пускать ли кроме механики ещё и реализацию; `floors` — нижний класс по роли (`top` —
 * класс провайдера по умолчанию); `capabilities` — классы, названные человеком; `keepDraft` —
 * сохранять черновик отвергнутого делегата; `promotion` — своё окно выученного для делегатов.
 */
export const delegationSchema = z.strictObject({
  enabled: z.boolean().default(false),
  implement: z.boolean().default(false),
  allow: z.array(delegationAllowSchema).max(32).default([]),
  floors: z
    .partialRecord(z.enum(LEAD_ROLES), z.union([capabilityClassSchema, z.literal('top')]))
    .optional(),
  capabilities: z.array(capabilityRowSchema).max(64).default([]),
  keepDraft: z.boolean().default(false),
  promotion: promotionSchema.optional(),
});
export type Delegation = z.infer<typeof delegationSchema>;

/** Делегирование выключено: то, что действует, когда настройки нет (и всегда у «Максимум качества»). */
export const DELEGATION_OFF: Delegation = {
  enabled: false,
  implement: false,
  allow: [],
  capabilities: [],
  keepDraft: false,
};

/** Бюджета задачи здесь нет намеренно (F3): расход судит наблюдатель, а не потолок. */
export const leadSettingsSchema = z.strictObject({
  profile: z.enum(LEAD_PROFILES),
  roles: roleTableSchema.optional(),
  parallelism: z.number().int().min(1).max(LEAD_PARALLELISM_MAX),
  promotion: promotionSchema,
  alwaysAsk: z
    .array(z.enum(LEAD_ALWAYS_ASK))
    .max(LEAD_ALWAYS_ASK.length)
    .refine((asks) => new Set(asks).size === asks.length, {
      message: 'alwaysAsk is a subset: no repeats',
    }),
  classThresholds: classThresholdsSchema,
  /** Режим моделей ревью (владелец, 10.11.2026): одинаков во всех профилях — выбор проекта его не перебивает. */
  reviewMode: z.enum(REVIEW_MODES),
  /** Пол модели шага плана (владелец, 11.11.2026): одинаков во всех профилях — «Экономно» его держит. */
  planFloor: z.enum(PLAN_FLOORS),
  /**
   * Несколько провайдеров (этап 18): нет — выключено. Читается отдельно (`delegationOf` в
   * `lead-resolve.ts`), не общим полем профиля: «Максимум качества» держит его выключенным жёстко.
   */
  delegation: delegationSchema.optional(),
  /**
   * Слияние планов (этап 18, P229): нет — выключено. Читается отдельно (`fusionOf`), как
   * делегирование, но «Максимум качества» его не выключает: это вклад в качество плана.
   */
  fusion: fusionSchema.optional(),
});
export type LeadSettings = z.infer<typeof leadSettingsSchema>;

/** С какого уровня поле действующих настроек (`economy/lead-settings`). */
export type LeadSource = 'profile' | 'defaults' | 'project';

/**
 * Расширение шире политики машины срезано и названо (P144): что просили, что действует, чем
 * срезано и с какого уровня просьба. Его несут действующие настройки и ответ оценки.
 */
export interface LeadWarning {
  field: 'parallelism';
  asked: number;
  applied: number;
  cap: 'queue.sessionSlots';
  source: LeadSource;
}

/** Правка поверх профиля: любое поле, вложенный объект — целиком (строка роли — тоже целиком). */
export const leadSettingsPatchSchema = leadSettingsSchema.partial();
export type LeadSettingsPatch = z.infer<typeof leadSettingsPatchSchema>;

/** Раздел `lead` настройки ядра (D11): умолчания машины и правки по проектам (ключ репозитория). */
export const leadSectionSchema = z.strictObject({
  defaults: leadSettingsPatchSchema.optional(),
  projects: z.record(line(1000), leadSettingsPatchSchema).optional(),
});
export type LeadSection = z.infer<typeof leadSectionSchema>;

const ceilingAt = (effort: string): RoleRow => ({ tier: 'ceiling', effort });

/**
 * Умолчания профилей (D7): ступени относительны лестнице переходника, усилия — данные реестра.
 * «Сбалансировано» — умолчание; «Максимум качества» поднимает план и разведку и даёт ревью xhigh.
 */
export const LEAD_PROFILE_DEFAULTS: Readonly<Record<LeadProfile, LeadSettings>> = {
  economy: {
    profile: 'economy',
    roles: {
      intake: ceilingAt('medium'),
      recon: ceilingAt('medium'),
      plan: ceilingAt('medium'),
      implement: ceilingAt('medium'),
      mechanical: { tier: 'lower-if-mechanical', effort: 'medium' },
      review: ceilingAt('medium'),
      integrate: ceilingAt('medium'),
    },
    parallelism: 2,
    promotion: PROMOTION_DEFAULT,
    alwaysAsk: [],
    classThresholds: CLASS_THRESHOLDS_DEFAULT,
    reviewMode: REVIEW_MODE_DEFAULT,
    planFloor: PLAN_FLOOR_DEFAULT,
  },
  balanced: {
    profile: 'balanced',
    roles: {
      intake: ceilingAt('high'),
      recon: ceilingAt('high'),
      plan: ceilingAt('high'),
      implement: ceilingAt('high'),
      mechanical: { tier: 'lower-if-mechanical', effort: 'high' },
      review: ceilingAt('high'),
      integrate: ceilingAt('high'),
    },
    parallelism: 4,
    promotion: PROMOTION_DEFAULT,
    alwaysAsk: [],
    classThresholds: CLASS_THRESHOLDS_DEFAULT,
    reviewMode: REVIEW_MODE_DEFAULT,
    planFloor: PLAN_FLOOR_DEFAULT,
  },
  'max-quality': {
    profile: 'max-quality',
    roles: {
      intake: ceilingAt('high'),
      recon: { tier: 'raise-for-planning' },
      plan: { tier: 'raise-for-planning' },
      implement: ceilingAt('high'),
      mechanical: ceilingAt('high'),
      review: ceilingAt('xhigh'),
      integrate: ceilingAt('high'),
    },
    parallelism: 6,
    promotion: PROMOTION_DEFAULT,
    alwaysAsk: [],
    classThresholds: CLASS_THRESHOLDS_DEFAULT,
    reviewMode: REVIEW_MODE_DEFAULT,
    planFloor: PLAN_FLOOR_DEFAULT,
  },
};

// ── карта разведки ────────────────────────────────────────────────────────────────────────

/** Итог шага разведки (P136): не больше 20 строк, файлы с причиной, тела файлов нет. */
export const RECON_MAP_LINES_MAX = 20;
export const reconMapSchema = z.strictObject({
  lines: z.array(line(300)).min(1).max(RECON_MAP_LINES_MAX),
  files: z.array(z.strictObject({ path: line(500), why: line(300) })).max(60),
  tests: z.array(line(500)).max(60),
  owners: z.array(line(200)).max(20),
});
export type ReconMap = z.infer<typeof reconMapSchema>;
