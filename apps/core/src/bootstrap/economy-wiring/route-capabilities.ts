import type { CapabilityClass } from '@agentdeck/contracts/core/capability';
import type { z } from 'zod';
import type { routesSectionSchema } from '@agentdeck/contracts/core/config';
import type { RefusalCode, Route } from '@agentdeck/contracts/core/routes';
import type { CliAdapter } from '../../adapters/index.ts';
import { compat } from '../../routes/compat/compat.ts';
import { OWN_ROUTE_ID } from '../../routes/local/own/route/context.ts';
import { compatAdapterOf } from '../session-road/compat-gate.ts';
import { userRouteId } from '../../routes/local/user/user.ts';
import { stubRouteId } from '../../routes/stub/stub.ts';

type RoutesSection = z.infer<typeof routesSectionSchema>;

/**
 * Классы способности, названные конфигом маршрутов (этап 18, §3.2): своя модель
 * (`routes.localOwn.models[].capability` → `local:own`), сервер человека
 * (`localUser[].capabilities` → `local:user:<id>`) и заглушка (`stub[].capabilities` →
 * `stub:<name>`). Вход суда `tier` — сильнее фактов поставщика: модель локального сервера
 * поставщику CLI неизвестна. Нет ни одного класса — пусто.
 */
export function routeCapabilitiesOf(
  routes: RoutesSection | undefined,
): Record<string, Record<string, CapabilityClass>> {
  const out: Record<string, Record<string, CapabilityClass>> = {};
  const own: Record<string, CapabilityClass> = {};
  for (const m of routes?.localOwn?.models ?? []) if (m.capability) own[m.id] = m.capability;
  if (Object.keys(own).length > 0) out[OWN_ROUTE_ID] = own;
  for (const u of routes?.localUser ?? [])
    if (u.capabilities && Object.keys(u.capabilities).length > 0)
      out[userRouteId(u.id)] = { ...u.capabilities };
  for (const s of routes?.stub ?? [])
    if (s.capabilities && Object.keys(s.capabilities).length > 0)
      out[stubRouteId(s.name)] = { ...s.capabilities };
  return out;
}

/** Модель пробы пары: имя не судится — модель отдана маршрутом при любом шаблоне набора. */
const PROBE_MODEL = 'compat-probe';

/**
 * Пары переходник × маршрут, которым судья `compat` откажет при ЛЮБОЙ модели и политике задачи
 * (этап 18, P199/P230): `<adapter>@<route>` → код. Вход суда `tier` (`TierInput.refusedBy`) —
 * делегат на такой паре снят до выбора, а не отдан сеансу, который не стартует. Судит сам
 * `compat` над настоящими возможностями (судья один, P01) при самой щедрой политике: набор
 * пускает пару, маршрут доступен, модель обслуживается, DLP и инструменты не требуются, звено
 * переводит любой диалект — остаётся отказ, присущий паре (заготовка, нет хука ядра, нет канала,
 * обход, окно не сказать — `window_untellable`). Отказы модели и задачи судит запуск, как прежде.
 */
export function delegateRefusalsOf(
  adapters: readonly CliAdapter[],
  routes: readonly Pick<Route, 'id' | 'caps'>[],
): Record<string, RefusalCode> {
  const out: Record<string, RefusalCode> = {};
  for (const adapter of adapters)
    for (const route of routes) {
      const translations = adapter.caps.channels.flatMap((channel) =>
        route.caps.dialects.map((to) => ({ from: channel.dialect, to })),
      );
      const verdict = compat(
        compatAdapterOf(adapter),
        {
          id: route.id,
          caps: route.caps,
          availability: { state: 'value', onUnknown: 'retry-until' },
          credential: 'none',
        },
        { id: PROBE_MODEL, served: 'value' },
        {
          allowed: [{ adapter: adapter.id, route: route.id, modelPattern: '*' }],
          dlp: { required: false, parses: [] },
          translations,
          needsTools: false,
        },
      );
      if (verdict.kind === 'refused') out[`${adapter.id}@${route.id}`] = verdict.code;
    }
  return out;
}
