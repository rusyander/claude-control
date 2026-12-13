import type {
  Capability,
  CapabilityClass,
  CapabilityFacts,
  CapabilityRow,
} from '@agentdeck/contracts/core/capability';

/** Откуда класс: поставщик CLI, конфиг маршрута, машина (ур. 2), проект (ур. 4), выученное, ничего. */
export type CapabilitySource = 'provider' | 'route' | 'machine' | 'repo' | 'learned' | 'none';

export interface CapabilityInput {
  adapter: string;
  routeId: string;
  /** Модель шага; `null` — модель CLI по умолчанию. */
  model: string | null;
  /** Факты поставщика этого переходника (`CliAdapter.capability`, сборка `capabilitiesOf`); нет — поставщик класса не знает. */
  provider?: CapabilityFacts;
  /**
   * Классы, названные конфигом маршрута (`ownModelSchema.capability`,
   * `userRouteSchema.capabilities`): имя модели → класс. Сильнее поставщика: модель локального
   * сервера поставщику CLI неизвестна.
   */
  route?: Readonly<Record<string, CapabilityClass>>;
  /** Уровень 2 — `lead.delegation.capabilities`: человек может и поднять, и опустить. */
  machine?: readonly CapabilityRow[];
  /** Уровень 4 — файл проекта: только опускает; подъём отвергнут и назван. */
  repo?: readonly CapabilityRow[];
  /** Понижение по выученному (§3.7): только опускает. */
  learned?: CapabilityClass | null;
}

export interface CapabilityResolution {
  capability: Capability;
  source: CapabilitySource;
  /** Каждый шаг разрешения, включая отвергнутый подъём уровня 4. */
  why: string[];
}
