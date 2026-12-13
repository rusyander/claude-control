import type { RouteGrantRole } from '@agentdeck/contracts/core/journal';
import type { AllowedRoute } from './tier.types.ts';

/** Роль, которую шаг требует от тройки: роль чужого CLI или `lead` — только тройки с полными правами. */
export type RequiredGrant = RouteGrantRole | 'lead';

/** Шаг, единица и задача — уровни правки, по которым ищется D. */
export type GrantIds = { taskId: string; unitId: string | null; stepId: string | null };

export interface DefaultProvider {
  adapter: string | undefined;
  /** Откуда D — для строки решения. */
  from: 'default-override' | 'task' | 'none';
}

/** Раскладка троек по ролям шага (`grantFilter`). */
export interface GrantSplit {
  granted: AllowedRoute[];
  ungranted: AllowedRoute[];
  /** Тройки с ограниченными ролями, пускающие механику или реализацию: только по вердикту `delegate`. */
  delegates: AllowedRoute[];
  reasons: string[];
}
