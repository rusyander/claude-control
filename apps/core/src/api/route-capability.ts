import type {
  CapabilityClass,
  CapabilityFacts,
  CapabilityRow,
} from '@agentdeck/contracts/core/capability';
import type { LeadRole } from '@agentdeck/contracts/core/lead';
import type { Route, RouteClassSource, RouteModelClass } from '@agentdeck/contracts/core/routes';
import { capabilityOf, type CapabilitySource } from '../economy/capability/index.ts';
import { modelMatches } from '../economy/tier-started.ts';

/**
 * Класс способности модели маршрута для экрана маршрутов (этап 18, §5, P201, P230): ТОТ ЖЕ
 * разрешитель `capabilityOf`, что у суда `delegate` и ревью, — экран не держит второй таблицы
 * классов. Факты поставщика читаются на маршрутах поставщика — вход CLI (`cli-login`) и ключ API
 * (`api-key`), как у суда (`capabilityOn`): модель своего сервера поставщику CLI неизвестна. Вход
 * CLI называет переходник сам; ключ API ходит любым CLI — переходником берётся тот, чьи факты знают
 * модель. Строка класса машины с `adapter` на маршруте без одного переходника экрану не видна:
 * она названа в причине, а не показана как «не задан». Чистая функция, всё приходит данными.
 */

/** Разжалование делегата обучением для пары (проект, роль): причина — строка `delegateDemotionOf`. */
export interface RouteDemotion {
  route: string;
  model: string | null;
  project: string;
  role: LeadRole;
  why: string;
  /** На чём суд: свои пробы модели (`route`) или пробы её класса (`capability`). */
  basis: 'route' | 'capability';
}

export interface RouteClassInput {
  route: Pick<Route, 'id' | 'kind' | 'caps'>;
  /** `null` — модель CLI по умолчанию. */
  model: string | null;
  /** Факты поставщика по id переходника (`capabilitiesOf`). */
  facts: Readonly<Record<string, CapabilityFacts>>;
  /** Классы конфига маршрутов (`routeCapabilitiesOf`): id маршрута → модель → класс. */
  routeCapabilities: Readonly<Record<string, Readonly<Record<string, CapabilityClass>>>>;
  /** Строки класса настройки машины (`lead.defaults.delegation.capabilities`). */
  machine: readonly CapabilityRow[];
  /** Строка проекта заменяет строку машины целиком (P203): репозиторий → его строки класса. */
  projects: Readonly<Record<string, readonly CapabilityRow[]>>;
  demotions: readonly RouteDemotion[];
}

/** Маршрут поставщика: факты поставщика читаются на нём (то же правило, что `capabilityOn` суда). */
const isVendorRoute = (kind: Route['kind']): boolean => kind === 'cli-login' || kind === 'api-key';

/**
 * Переходник, чьим судом экран судит класс: вход CLI называет его привязкой; ключ API — первый CLI,
 * чьи факты поставщика знают модель; прочие маршруты обслуживают несколько CLI — переходника нет (`''`).
 */
export function routeAdapterOf(
  route: Pick<Route, 'id' | 'kind' | 'caps'>,
  model: string | null,
  facts: Readonly<Record<string, CapabilityFacts>>,
): string {
  const binding = route.caps.binding;
  if (binding.via === 'cli-login') return binding.adapter;
  if (route.kind !== 'api-key') return '';
  return (
    Object.keys(facts).find(
      (adapter) =>
        // Ступени и `names` (у Codex и Gemini ступеней нет, класс задают только имена), но без
        // `defaultCapability`: «класс по умолчанию» CLI модель маршрута ключа не называет.
        capabilityOf({
          adapter,
          routeId: route.id,
          model,
          provider: { ...facts[adapter]!, defaultCapability: undefined },
        }).source === 'provider',
    ) ?? ''
  );
}

const SOURCE: Record<CapabilitySource, RouteClassSource> = {
  provider: 'provider',
  route: 'you',
  machine: 'you',
  repo: 'project',
  learned: 'learned',
  none: 'none',
};

export function routeModelClassOf(input: RouteClassInput): RouteModelClass {
  const { route, model } = input;
  const adapter = routeAdapterOf(route, model, input.facts);
  const vendorFacts = isVendorRoute(route.kind) ? input.facts[adapter] : undefined;
  const declared = input.routeCapabilities[route.id];
  const resolve = (machine: readonly CapabilityRow[]) =>
    capabilityOf({
      adapter,
      routeId: route.id,
      model,
      ...(vendorFacts ? { provider: vendorFacts } : {}),
      ...(declared ? { route: declared } : {}),
      machine,
    });
  const base = resolve(input.machine);
  const projects: NonNullable<RouteModelClass['projects']> = [];
  for (const [repoKey, rows] of Object.entries(input.projects)) {
    const own = resolve(rows);
    if (own.capability !== base.capability) projects.push({ repoKey, class: own.capability });
  }
  // У экрана строки модели оси проекта нет, поэтому каждое разжалование несёт свой охват — проект
  // и роль, для которых суд снял делегата (F-174): экран называет охват, а не «понижен везде».
  const demoted = input.demotions
    .filter((d) => d.route === route.id && d.model === model)
    .map((d) => ({ why: d.why, basis: d.basis, project: d.project, role: d.role }));
  const why = [...base.why];
  if (adapter === '')
    for (const row of input.machine)
      if (
        row.adapter !== undefined &&
        (row.route === undefined || row.route === route.id) &&
        (model === null ? row.model === '*' : modelMatches(row.model, model))
      )
        why.push(
          `machine row ${row.model} sets ${row.capability} only for ${row.adapter} on this route: the class above is for any other CLI`,
        );
  return {
    class: base.capability,
    source: demoted.length > 0 ? 'learned' : SOURCE[base.source],
    why,
    ...(projects.length > 0 ? { projects } : {}),
    ...(demoted.length > 0 ? { demoted } : {}),
  };
}
