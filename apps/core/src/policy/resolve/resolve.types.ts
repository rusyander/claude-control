import type { JournalDataV1 } from '@agentdeck/contracts/core/journal';
import type { RouteKind } from '@agentdeck/contracts/core/routes';

/**
 * Разрешённая тройка (переходник, маршрут, шаблон модели) — форма журнала (11 §Policy); с этапа 18
 * может нести `roles` — роли тройки чужого CLI (`economy/route-grants.ts`).
 */
export type AllowedRoute = JournalDataV1['task.created']['allowedRoutes'][number];

/** Роль тройки чужого CLI (этап 18): механика, реализация, второе ревью. */
export type GrantRole = NonNullable<AllowedRoute['roles']>[number];

/** Уровни, которые только СУЖАЮТ набор (06 §Precedence): сценарий, файлы проекта, слой человека. */
export type NarrowingLevel = 3 | 4 | 5;

/**
 * Слой уровня 3–5: какие тройки он оставляет. `routes` — список троек (каждая обязана быть
 * внутри текущего набора, иначе это расширение — отказ с именем); `kinds` — «только контур» /
 * «только локальная» видами маршрутов. Оба — пересечение. Тройка списка с `roles` (этап 18) сужает
 * роли тройки набора; роль шире той, что у тройки уже есть, — расширение, отказ с именем.
 */
export interface RouteNarrowing {
  level: NarrowingLevel;
  /** Кто это сказал: `r1: .agentdeck/scenario.json`. */
  source: string;
  routes?: readonly AllowedRoute[];
  kinds?: readonly RouteKind[];
}

/** Активный контур (уровень 1 — платформа): `required` сводит набор к своему шлюзу. */
export interface ContourPolicy {
  contourId: string;
  mode: 'required' | 'best-effort';
  /** Доступность шлюза; `down` при `required` — отказ, никогда не облако вендора (P118). */
  gateway: 'up' | 'down' | 'unknown';
  /**
   * Модель контура по умолчанию (`defaultModel` карточки; пусто — нет). При `required` ею идёт
   * шаг, которому никто не назвал модель (s10 G7): иначе маршрут с адресом отказал бы «needs a
   * concrete model». Названную модель (правка, потолок задачи, модель шага) не заменяет.
   */
  model?: string;
}

export interface AllowedSetInput {
  /** Выбор человека при запуске или живой командой (уровень 2). */
  launch: readonly AllowedRoute[];
  /**
   * Провайдер по умолчанию D (этап 18): его тройки несут все роли, чужие без `roles` — только
   * второе ревью. Нет — роли не судятся (как до этапа 18).
   */
  defaultAdapter?: string;
  /**
   * Тройки уровня 2 с ролями (этап 18): входы других CLI как `cross-review`, разрешения
   * `lead.delegation.allow` при включённом делегировании. Уровень 2 может расширить.
   */
  grants?: readonly AllowedRoute[];
  /** Вход CLI переходника, если такой маршрут настроен (`cli-login:<adapter>`); нет — `undefined`. */
  cliLoginOf: (adapter: string) => AllowedRoute | undefined;
  narrowings: readonly RouteNarrowing[];
  contour?: ContourPolicy;
}

/** Строка «что применено / что отвергнуто» — уровень, путь и причина для экрана запуска. */
export interface AllowedSetEntry {
  level: 1 | 2 | NarrowingLevel;
  path: string;
  reason: string;
}

export type AllowedSetResolution =
  | {
      kind: 'set';
      allowedRoutes: AllowedRoute[];
      /** Уровень источника итогового набора (журнал: `routesSourceLevel`). */
      sourceLevel: number;
      /** Провайдер по умолчанию входа (журнал: `task.created.defaultAdapter`); нет — не назван. */
      defaultAdapter?: string;
      applied: AllowedSetEntry[];
      rejected: AllowedSetEntry[];
    }
  | {
      kind: 'refused';
      /** `route_unavailable` — шлюз обязательного контура лежит; `not_allowed` — сужено в пустоту. */
      code: 'route_unavailable' | 'not_allowed';
      reasons: string[];
      applied: AllowedSetEntry[];
      rejected: AllowedSetEntry[];
    };
