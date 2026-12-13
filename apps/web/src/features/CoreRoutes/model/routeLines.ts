import type { LeadRole } from '@agentdeck/contracts/core/lead';
import type { RouteView } from '@agentdeck/contracts/core/panel-api';
import type { RouteClassSource, RouteModelClass } from '@agentdeck/contracts/core/routes';

/**
 * Строка маршрута для экрана (`GET /v1/routes`, 11 §Policy): ключи словаря и их параметры. О
 * доступе — только вид и наличие (P111): значения в ответе нет, и строка его не ищет. Факт, который
 * ядро не прочитало (`null`), показывается как «не прочитан», а не как «нет».
 */

export interface TextRef {
  key: string;
  params?: Record<string, string | number>;
}

export interface RouteLine {
  id: string;
  kind: RouteView['kind'];
  credential: TextRef;
  price: TextRef;
  limit: TextRef;
  /** Имена моделей; `null` — список не прочитан. */
  models: string[] | null;
  /** Класс способности каждой модели (этап 18); `null` у модели — ядро класс не разрешало. */
  classes: ModelClassLine[];
  exhausted: boolean;
}

export interface ModelClassLine {
  model: string;
  /** Класс и откуда он взят; `null` — ядро класса не прислало (ответ старого ядра). */
  cls: RouteModelClass | null;
}

/** Откуда класс: ключи словаря чипа; `none` — класс не назван никем. */
export const SOURCE_KEY: Record<RouteClassSource, string> = {
  provider: 'coreLaunch.routes.source.provider',
  you: 'coreLaunch.routes.source.you',
  project: 'coreLaunch.routes.source.project',
  learned: 'coreLaunch.routes.source.learned',
  none: 'coreLaunch.routes.source.none',
};

/** Охват одного разжалования: проект и роль ключа обучения. */
export interface DemotionScope {
  project: string;
  role: LeadRole;
}

/**
 * Охваты разжалований модели без повторов, в порядке ответа (F-174): суд снимает делегата только
 * для пары (проект, роль), поэтому экран называет пары, а не «понижен везде». Одна пара приходит
 * дважды, когда маршрут обслуживает несколько CLI. Ответ старого ядра без охвата — пусто.
 */
export function demotionScopes(demoted: RouteModelClass['demoted']): DemotionScope[] {
  const out: DemotionScope[] = [];
  for (const { project, role } of demoted ?? []) {
    if (project === undefined || role === undefined) continue;
    if (!out.some((s) => s.project === project && s.role === role)) out.push({ project, role });
  }
  return out;
}

/** Чип источника: «понижен обучением» тревожит, «не задан» предупреждает, остальные нейтральны. */
export function sourceTone(source: RouteClassSource): 'neutral' | 'warning' | 'danger' {
  if (source === 'learned') return 'danger';
  if (source === 'none') return 'warning';
  return 'neutral';
}

const P = 'coreLaunch.routes';

function credentialOf(c: RouteView['credential']): TextRef {
  if (c === null) return { key: `${P}.credential.unknown` };
  if (c.kind === 'none') return { key: `${P}.credential.none` };
  return { key: `${P}.credential.${c.present ? 'present' : 'absent'}`, params: { kind: c.kind } };
}

function priceOf(p: RouteView['price']): TextRef {
  if (p === null) return { key: `${P}.price.unknown` };
  if (p.unit === 'money') return { key: `${P}.price.money`, params: { source: p.source } };
  return { key: `${P}.price.${p.unit}` };
}

function limitOf(l: RouteView['limit']): TextRef {
  if (l === null) return { key: `${P}.limit.unknown` };
  if (l.kind === 'slot') return { key: `${P}.limit.slot`, params: { slots: l.slots } };
  return { key: `${P}.limit.${l.kind}` };
}

export function routeLines(routes: readonly RouteView[]): RouteLine[] {
  return routes.map((r) => ({
    id: r.id,
    kind: r.kind,
    credential: credentialOf(r.credential),
    price: priceOf(r.price),
    limit: limitOf(r.limit),
    models: r.models === null ? null : r.models.map((m) => m.id),
    classes: (r.models ?? []).map((m) => ({ model: m.id, cls: m.capability ?? null })),
    exhausted: r.exhausted,
  }));
}
