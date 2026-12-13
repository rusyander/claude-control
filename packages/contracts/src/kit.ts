import { boolean, object, string, enum as zodEnum } from 'zod';
import type { DiffLine } from './history.ts';
import { kitModeSchema, type KitMode } from './local-models.ts';

/**
 * Встроенный набор панели (В2): навыки, команды-пайплайны, правила и хуки,
 * которые едут с приложением и подключаются к агенту слоем запуска.
 */

export const kitItemKinds = ['skill', 'command', 'agent', 'rule', 'hook'] as const;
export type KitItemKind = (typeof kitItemKinds)[number];

/** Виды, у которых есть одноимённый двойник в глобальном слое человека. */
export const kitTwinKinds = ['skill', 'command', 'agent'] as const;
export type KitTwinKind = (typeof kitTwinKinds)[number];

/**
 * `builtin` — как в приложении; `modified` — поверх него лежит копия «моё»;
 * `added` — встроенного нет, элемент взят человеком из глобального слоя.
 */
export type KitItemOrigin = 'builtin' | 'modified' | 'added';

/** Чья версия одноимённого навыка, команды или субагента побеждает: человека или набора панели. */
export type KitWinner = 'user' | 'kit';

/** Набор панели подключается флагом запуска — его навыки зовутся с этим префиксом. */
export const KIT_SKILL_PREFIX = 'agentdeck-kit:';

/**
 * Имя, под которым сеанс зовёт навык (команду, субагента): свой у человека (`<имя>`) или набора
 * панели (`agentdeck-kit:<имя>`). Одно правило на сервер (строка выбора сеансу в режиме «оба
 * набора», `domains/kit/winner-line.ts`) и ядро (бриф шага «внутри скилла»).
 * - у человека одноимённого нет — навык набора (иначе шаг ссылался бы в пустоту);
 * - двойник есть и человек выбрал набор — навык набора;
 * - двойник есть, выбора нет или выбран «ваш» — глобальный, как всегда было.
 */
export function kitSkillId(name: string, userHasTwin: boolean, winner?: KitWinner): string {
  return userHasTwin && winner !== 'kit' ? name : `${KIT_SKILL_PREFIX}${name}`;
}

export interface KitItem {
  /** Путь файла внутри набора (`skills/read-before-edit/SKILL.md`) — он же ключ. */
  id: string;
  kind: KitItemKind;
  name: string;
  description: string;
  origin: KitItemOrigin;
  enabled: boolean;
  /**
   * У человека в `~/.claude` есть навык, команда или субагент с тем же именем. В
   * гибриде побеждает выбранная сторона; по умолчанию — пользовательская.
   */
  conflict?: {
    userPath: string;
    /** Чья сторона берётся; пока человек не выбрал (`chosen` = false) — его глобальный. */
    winner: KitWinner;
    /** Человек выбрал сам. Нет — спор ещё не решён, страница набора показывает его с выбором. */
    chosen: boolean;
    /** Текст набора и глобальный совпадают (без учёта концов строк и хвостовых пробелов). */
    same: boolean;
  };
}

/** Почему провайдер не получает набор — код для словаря, не текст. */
export type KitUnsupportedReason = 'no-run-layer' | 'not-installed';

/**
 * Куда доходят хуки набора (экономия и охрана, `hooks/lib/run.mjs`) — код для словаря:
 * - `run` — панель подключает их сама на каждый запуск;
 * - `variant` — человек ставит вариант руками (`variants/<cli>/`), панель на запуск их не несёт;
 * - `never-fire` — формат хуков у CLI есть, но выпуск их не зовёт (Continue `cn` 1.5.47);
 * - `not-runnable` — панель этот CLI не запускает (Cursor);
 * - `no-tool-loop` — у CLI нет цикла инструментов, перехватывать нечего (Aider).
 */
export const KIT_HOOKS_REACH = [
  'run',
  'variant',
  'never-fire',
  'not-runnable',
  'no-tool-loop',
] as const;
export type KitHooksReach = (typeof KIT_HOOKS_REACH)[number];

export interface KitProviderView {
  id: string;
  title: string;
  mode: KitMode;
  /** Режимы, которые этот CLI умеет; пусто — набор к нему не доезжает. */
  modes: KitMode[];
  reason?: KitUnsupportedReason;
  /** Режим действует только на контуре локальной модели (Qwen Code «Наши»). */
  localOnly?: boolean;
  /** Что из набора доезжает до CLI; нет поля — всё. У Codex — правила и навыки. */
  carries?: KitItemKind[];
  /** Куда доходят хуки набора; нет поля — провайдер не объявлен (`run`/`variant`/причина). */
  hooks?: KitHooksReach;
}

/** Навык, команда или субагент, который есть только в глобальном слое. */
export interface KitGlobalItem {
  kind: KitTwinKind;
  name: string;
  path: string;
  description: string;
}

export interface KitResponse {
  version: string;
  items: KitItem[];
  providers: KitProviderView[];
  /** Где лежат копии «моё» — их правит и агент по кнопке «Улучшить». */
  mineDir: string;
  builtinDir: string;
  /** Глобальный слой Claude Code, с которым идёт сверка. */
  globalDir: string;
  globalOnly: KitGlobalItem[];
}

export interface KitItemContent {
  id: string;
  builtin: string;
  /** Копия «моё»; нет — `null`. */
  mine: string | null;
  /** Одноимённый глобальный файл; нет — `null`. */
  global: string | null;
  /** Построчная разница «глобальный → набор»; нет двойника или текст слишком велик — `null`. */
  diff: DiffLine[] | null;
}

const kitIdSchema = string().min(1).max(300);

export const kitModeBodySchema = object({ provider: string().min(1).max(40), mode: kitModeSchema });
export const kitItemWriteSchema = object({ id: kitIdSchema, content: string().max(200_000) });
export const kitItemEnabledSchema = object({ id: kitIdSchema, enabled: boolean() });
export const kitConflictSchema = object({ id: kitIdSchema, winner: zodEnum(['user', 'kit']) });
export const kitGlobalExportSchema = object({ id: kitIdSchema });
export const kitGlobalImportSchema = object({
  kind: zodEnum(kitTwinKinds),
  name: string()
    .min(1)
    .max(120)
    .regex(/^[\p{L}\p{N}_.-]+$/u),
});
