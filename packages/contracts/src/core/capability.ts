import { z } from 'zod';

/**
 * Класс способности модели (этап 18, §3.2 плана): грубая шкала, по которой суд сравнивает модели
 * РАЗНЫХ CLI. Ступени лестницы и слова усилия у каждого CLI свои (`xhigh` Claude нет у Codex), и
 * сравнивать их между CLI нельзя (G6); класс — единственное общее мерило. Порядок слабее → сильнее;
 * `unknown` — класс не назван ни поставщиком, ни человеком: такая модель ниже любого класса (P202
 * в P1: только механика и никогда ревью). Отдельный лист: его читают и настройки ведущего, и
 * конфиг маршрутов, и образцы обучения — общий лист снимает круг импортов.
 */
export const CAPABILITY_CLASSES = ['light', 'standard', 'strong', 'frontier'] as const;
export type CapabilityClass = (typeof CAPABILITY_CLASSES)[number];

/** Класс или «неизвестно» — то, что суд видит у маршрута и модели. */
export type Capability = CapabilityClass | 'unknown';

export const capabilityClassSchema = z.enum(CAPABILITY_CLASSES);

/** Ранг класса: `unknown` — −1, ниже любого названного. */
export function capabilityRank(c: Capability): number {
  return c === 'unknown' ? -1 : CAPABILITY_CLASSES.indexOf(c);
}

/**
 * Факты способности одного CLI — данные поставщика (`@agentdeck/providers` `capabilityFactsOf`),
 * пришедшие в ядро через переходник: класс по ступени модели (приставки имён те же, что у лестницы)
 * и класс по умолчанию для модели, которой на лестнице нет (CLI без ступеней берёт свою модель).
 */
export interface CapabilityFacts {
  /** Ступени: имя ступени, её другие имена и класс. */
  rungs: readonly { model: string; ids: readonly string[]; capability: CapabilityClass }[];
  /** Класс модели вне ступеней; нет — `unknown`. */
  defaultCapability?: CapabilityClass;
  /**
   * Семейства по шаблону имени (`*` — любая последовательность), когда ступеней нет. Объявлены —
   * набор замкнут: имя без совпадения — `unknown`, а не `defaultCapability`, который остаётся
   * только модели CLI по умолчанию (F-111). Самый длинный шаблон побеждает.
   */
  names?: readonly { pattern: string; capability: CapabilityClass }[];
}

/**
 * Класс, названный человеком (`lead.delegation.capabilities`, уровень 2) или файлом проекта
 * (уровень 4, только понижает): переходник и маршрут (нет — любые) и шаблон модели — как в
 * разрешённом наборе (`*` — любая последовательность).
 */
export const capabilityRowSchema = z.strictObject({
  adapter: z.string().min(1).max(64).optional(),
  route: z.string().min(1).max(200).optional(),
  model: z.string().min(1).max(200),
  capability: capabilityClassSchema,
});
export type CapabilityRow = z.infer<typeof capabilityRowSchema>;

/** Сложность куска для делегирования (§3.3): `hard` — всегда остаётся на провайдере по умолчанию. */
export const DELEGATION_DIFFICULTIES = ['trivial', 'routine', 'hard'] as const;
export type DelegationDifficulty = (typeof DELEGATION_DIFFICULTIES)[number];

/**
 * Решение класса `delegate` (§3.3, судья `economy/delegate`): отдать кусок другому
 * CLI или оставить на провайдере по умолчанию, с полом класса и каждой причиной. Суд `tier` читает
 * его как `TierInput.delegation`; нет решения — путь прежний.
 */
export interface DelegationDecision {
  verdict: 'delegate' | 'keep';
  difficulty: DelegationDifficulty;
  /** Нижний класс модели, которой кусок можно отдать. */
  floor: CapabilityClass;
  reasons: string[];
  /** Записанные признаки, по которым решено (роль, договор плана, класс задачи, риски, покрытие). */
  signals: Record<string, string | number | boolean | null>;
}
