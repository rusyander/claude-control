import type { AllowedRoute } from '../../policy/resolve/resolve.types.ts';

/** Разрешённый набор новой задачи: тройки (с ролями чужих CLI), уровень источника и D. */
export interface LaunchRouteSet {
  routes: AllowedRoute[];
  level: number;
  /** Провайдер по умолчанию (`task.created.defaultAdapter`); нет — входа CLI нет ни у кого. */
  defaultAdapter?: string;
  /** Набор отказан решателем (пуст): код и причины — вызывающий называет их, а не молчит (F-206). */
  refused?: { code: string; reasons: string[] };
}
