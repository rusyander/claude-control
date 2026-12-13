import type { ConductorHandle, ConductorWiringDeps, ZoneHooks } from './conductor-wiring.types.ts';
import { delegationDraftHooks } from './delegation-draft.ts';
import { delegationStaticHooks } from './delegation-static.ts';
import { fusionReadOnlyHooks } from './fusion-read-only.ts';
import { guardHooks } from './guard.ts';
import { humanHooks } from './human.ts';
import { integrationHooks } from './integration.ts';
import { leadHooks } from './lead.ts';
import { publishHooks, publishWiringFor } from './publish.ts';
import { loopHooks } from './loop.ts';
import { observerHooks } from './observer.ts';
import { startLoops, type Loops } from './loops.ts';
import { requirementsHooks } from './requirements.ts';
import { reviewLinkHooks, reviewLinkWiringFor } from './review-link.ts';
import { scenarioHooks, type ScenarioWiringDeps } from './scenario.ts';
import { processPin } from './session-start.ts';
import { splitEnvFor, splitHooks, xlPortFor } from './split.ts';
import { userLayerHooks } from './user-layer.ts';
import { wiringHooks } from './wiring.ts';

/**
 * Дирижёр этапа 4 в сборе: по файлу на зону, `boot.ts` запускает его один раз. Порядок крючков
 * постоянный и здесь: копия (F) раньше карты владения (D) на старте единицы, бриф и уровень (A)
 * раньше требований (C) и вопросов (E) перед шагом, слой пользователя (этап 7) после вопросов —
 * его отказ хука останавливает шаг раньше стража и публикатора, страж публикации (этап 6) раньше публикатора —
 * чужая публикация останавливает шаг до того, как ядро опубликует своё, цикл (B) последним — он
 * решает по фактам остальных. Исполнитель (`loops.ts`) зовёт их у каждой запущенной задачи ядра.
 */
export const ZONE_ORDER: readonly ZoneHooks[] = [
  wiringHooks,
  // Черновик отвергнутого делегата (этап 18) — сразу за копией: повтор на D начинает с базы единицы.
  delegationDraftHooks,
  // Ворота интеграции (этап 11, W3-18b) — сразу за копией: конфликт голов краснит шаг раньше
  // финальной проверки, которая без копии не идёт.
  integrationHooks,
  scenarioHooks,
  // План-кандидат слияния только читает (P229a): его правка копии откатывается, слот — провален,
  // раньше деления и прочих судов после шага (первый отказ решает, `run/hooks.ts`).
  fusionReadOnlyHooks,
  splitHooks,
  // Ступень L3 делегата (этап 18, WP4) — за судом владения и L4 зоны D, до ревью: статические
  // проверки реестра копии по тронутым единицам. Порядок отступает от спецификации (L3 раньше
  // L4): здесь дорогой прогон мутантов L4 идёт раньше дешёвой статической проверки L3. `postStep`
  // останавливается на первом отказе (`conductor/run/hooks.ts`), поэтому L3 — очередь проверок,
  // ожидание до 30 минут — не идёт на шаге, который L2 или L4 уже отверг (F-199, F-203).
  delegationStaticHooks,
  requirementsHooks,
  // Ведущий (этап 11, зона F) — после требований: карточка разбора собирается из уже записанных строк.
  leadHooks,
  humanHooks,
  userLayerHooks,
  observerHooks,
  guardHooks,
  // Ревью по ссылке (этап 10, F8) — раньше публикатора: итог в MR и «не пушить» решаются здесь.
  reviewLinkHooks,
  publishHooks,
  loopHooks,
];

/**
 * Опись слоя человека для шагов-навыков брифа (06:121): переходник шага по суду `tier`, копия
 * единицы, пин исполнителя. Слой репозитория не берётся — доверие копии решает дорога на запуске,
 * до него бриф называет только навыки самого человека. Нет переходника, описи или копии — `null`.
 */
export function stepInventory(deps: ConductorWiringDeps): ScenarioWiringDeps['userLayerInventory'] {
  const pin = (deps.loop ? deps.loop.pin : undefined) ?? (() => processPin());
  return (s) => {
    const tier = s.routing?.tier;
    const adapter = tier?.ok ? deps.adapters?.get(tier.adapter) : undefined;
    if (!adapter?.inventory || !s.copyDir) return null;
    return adapter.inventory(pin(), s.copyDir, false);
  };
}

/**
 * Пары «раньше → позже», на которых держится смысл зон: обход крючков `postStep` останавливается на
 * первом отказе, поэтому зона позже видит только шаги, которых более ранняя не отвергла. L3 делегата
 * идёт после суда владения и L4 (`splitHooks`) — иначе очередь настоящих проверок до 30 минут
 * гоняется на шаге, уже отвергнутом (F-33, F-203); суд «план-кандидат только читает» — до деления.
 * Порядок держит код сборки (`assertZoneOrder`), а не место в массиве, которое молча правится (F-50).
 */
export const ZONE_AFTER: readonly (readonly [earlier: ZoneHooks, later: ZoneHooks])[] = [
  [scenarioHooks, fusionReadOnlyHooks],
  [fusionReadOnlyHooks, splitHooks],
  [splitHooks, delegationStaticHooks],
];

/** Порядок зон нарушает пару из `ZONE_AFTER` (или зоны нет в списке) — сборка дирижёра не идёт. */
export function assertZoneOrder(order: readonly ZoneHooks[]): void {
  const broken = ZONE_AFTER.filter(([earlier, later]) => {
    const a = order.indexOf(earlier);
    const b = order.indexOf(later);
    return a === -1 || b === -1 || a > b;
  });
  if (broken.length > 0)
    throw new Error(
      `conductor zones out of order: ${broken.map(([a, b]) => `${a.name} must come before ${b.name}`).join('; ')}`,
    );
}

export function startConductor(
  deps: ConductorWiringDeps,
  order: readonly ZoneHooks[] = ZONE_ORDER,
): ConductorHandle {
  assertZoneOrder(order);
  const zoneDeps: ScenarioWiringDeps = { userLayerInventory: stepInventory(deps), ...deps };
  // Опись слоя нужна только сценарию; остальные зоны получают сами `deps`: их проводки
  // (`publishWiringFor`, `splitEnvFor`, `reviewLinkWiringFor`) — одна на объект `deps`, и ручка
  // ниже обязана держать ту же, что крючки (иначе `publish-now` двигал бы чужую очередь).
  const hooks = order.map((zone) => (zone === scenarioHooks ? zone(zoneDeps) : zone(deps)));
  deps.note('conductor.started', { zones: hooks.length });
  let loops: Loops | null = null;
  return {
    hooks,
    // Та же среда, что у `splitHooks(deps)` выше: `splitEnvFor` одна на одни `deps`.
    split: splitEnvFor(deps),
    // Та же проводка, что у `publishHooks(deps)`: `publish-now` двигает очередь, которой ждут попытки.
    publisher: publishWiringFor(deps).commands,
    // Та же проводка, что у `reviewLinkHooks(deps)`: ручка открывает задачу, крючки её ведут.
    reviewLink: reviewLinkWiringFor(deps),
    start() {
      if (loops || deps.loop === false || !deps.adapters) return;
      loops = startLoops({
        registry: deps.registry,
        road: deps.road,
        adapters: deps.adapters,
        scenariosDir: deps.layout.scenarios,
        hooks,
        note: deps.note,
        options: deps.loop ?? {},
        ...(deps.economy ? { economy: deps.economy } : {}),
        ...(deps.measureBase ? { measureBase: deps.measureBase } : {}),
        ...(deps.taskEnv ? { taskEnv: deps.taskEnv } : {}),
        ...(deps.allocator ? { allocator: deps.allocator.seats } : {}),
        // Родитель XL ждёт детей и запускает следующую волну (Q-2 s11).
        xl: xlPortFor(deps),
      });
    },
    running: () => loops?.running() ?? [],
    async stop() {
      // Исполнители — `keep`: сессии переживают остановку ядра, следующее их прикрепит (P89).
      await loops?.stop();
      deps.note('conductor.stopped', {});
    },
  };
}

export type {
  ConductorHandle,
  ConductorWiringDeps,
  LoopOptions,
  ZoneHooks,
} from './conductor-wiring.types.ts';
