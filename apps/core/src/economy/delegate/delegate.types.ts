import type { Capability, CapabilityClass } from '@agentdeck/contracts/core/capability';
import type { LeadRole, Promotion, TaskClass } from '@agentdeck/contracts/core/lead';
import type { RiskDecision } from '@agentdeck/contracts/core/risk';

/** Делегат набора, каким его видит суд: метка тройки и класс её модели. */
export interface DelegateCandidate {
  label: string;
  capability: Capability;
}

/**
 * Вход суда `delegate` (этап 18, §3.3): только записанные факты (P135), без regex. Собирает их
 * `bootstrap/economy-wiring/delegation-facts.ts` по свёртке и журналу; делегатов набора — суд
 * маршрута (`tier-delegate.ts`), чтобы оба судили по одним тройкам.
 */
export interface DelegationInput {
  /** Действующее делегирование (`delegationOf`): главный выключатель, реализация, полы ролей. */
  enabled: boolean;
  implement: boolean;
  floors?: Partial<Record<LeadRole, CapabilityClass | 'top'>>;
  /** «Максимум качества» держит делегирование выключенным: причина, иначе `null`. */
  forcedOff: string | null;
  /** Роль куска (`unit.created.role`); `null` — роли нет. */
  role: LeadRole | null;
  stepKind: string;
  /** Договор плана полон (файлы, интерфейс, проверка): механика без него понижена до реализации (P137). */
  contractComplete: boolean;
  /** Пути куска (`unit.created.ownedPaths`). */
  ownedPaths: readonly string[];
  taskClass: TaskClass | null;
  /**
   * Риск КУСКА судьёй `decideRisk` (`conductor/classify/risk.ts`): ступень, «неизвестно» (своих
   * путей нет — R2) и причины подъёма. Отдаётся только кусок не выше R1 (A1).
   */
  risk: Pick<RiskDecision, 'tier' | 'unknown'> & { reasons: readonly string[] };
  /**
   * Покрытие КУСКА его проверкой договора: проверка есть в реестре и её замыкание доходит до
   * своих путей куска. `null` — неизвестно (реестр не прочитан, проверки договора нет).
   */
  checkCovered: boolean | null;
  /** Почему покрытие такое — строка причины «оставить». */
  coverageWhy: string;
  /** `checks.mid` шага. */
  midChecks: string | null;
  /** Прошлый провал единицы: делегат или пониженная модель — единица больше не отдаётся. */
  priorFailure: 'delegated-failure' | 'lowered-failure' | null;
  /** Единица уже отдавалась: шаги правки и повтора идут на D (кусок отдаётся один раз). */
  delegatedBefore: boolean;
  /** Закрепление человеком (модель или CLI на шаге, единице, задаче): что и где. */
  humanPin: string | null;
  /** Делегаты набора, пускающие роль куска. */
  delegates: readonly DelegateCandidate[];
  /** Класс выбора провайдера по умолчанию — верх для пола `top`. */
  top: Capability;
  /**
   * Ожидаемая экономия окна (§3.7, вход WP5b); `null` — не судится: решают одни априорные правила
   * и флаг делегирования (пилот), `≤ 0` — оставить.
   */
  expectedSaving: number | null;
}

/**
 * Факты суда `delegate` шага от сборки (`delegationFactsOf`): вход суда без делегатов набора и
 * верха (их добавляет `routeStep`) и окно выученного делегатов (`delegation.promotion`, нет —
 * `PROMOTION_DEFAULT`), по которому `routeStep` снимает разжалованных до суда (§3.7).
 */
export type DelegationFacts = Omit<DelegationInput, 'delegates' | 'top'> & {
  promotion?: Promotion;
};
