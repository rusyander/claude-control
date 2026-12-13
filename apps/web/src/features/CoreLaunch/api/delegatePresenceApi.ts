import { useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import type { RoutesReply } from '@agentdeck/contracts/core/panel-api';
import { coreGet } from '@entities/CoreTask';
import { installedProviders, useProviderDetect } from '@entities/Provider';
import { queryKeys } from '@shared/api/query-keys';
import type { DelegatePresence } from '../model/delegationGrants';

/** Пришедший ответ главнее сбоя повторного чтения: прежний список честнее, чем «не проверено». */
const ids = (list: readonly string[] | undefined, failed: boolean) =>
  list ?? (failed ? null : undefined);

/**
 * D из ответа маршрутов ядра (F-377): поле есть — `{ id }` (`null` — входа CLI нет ни у кого); ответ
 * без поля (ядро старше) или сбой — `null`, «неизвестно», а не догадка «claude»; ответ идёт — `undefined`.
 */
function defaultAdapterOf(
  reply: RoutesReply | undefined,
  failed: boolean,
): DelegatePresence['defaultAdapter'] {
  if (reply === undefined) return failed ? null : undefined;
  return reply.defaultAdapter === undefined ? null : { id: reply.defaultAdapter };
}

/**
 * Наличие для строк делегирования (этап 18, P2): CLI в PATH (детект провайдеров) и маршруты реестра
 * ядра (`GET /v1/routes`, тот же ключ запроса, что у раздела маршрутов, — один кэш). Ядро молча
 * отбрасывает разрешение, чьего CLI или маршрута нет, — строка это называет. Запрос не удался —
 * `null`: наличие не проверено, строка говорит и это.
 */
export function useDelegatePresence(): DelegatePresence {
  const detect = useProviderDetect();
  const routes = useQuery({
    queryKey: queryKeys.core.routes,
    queryFn: () => coreGet<RoutesReply>('/routes'),
    retry: false,
  });
  const detectData = detect.data;
  const detectFailed = detect.isError;
  const routesData = routes.data;
  const routesFailed = routes.isError;
  return useMemo(
    () => ({
      installed: ids(detectData && installedProviders(detectData).map((p) => p.id), detectFailed),
      routes: ids(
        routesData?.routes.map((r) => r.id),
        routesFailed,
      ),
      // Вид маршрута называет реестр ядра: у id реестра (`corp-line`) начала-вида нет, и платный
      // маршрут без этого шёл бы за живой.
      routeKinds: routesData && Object.fromEntries(routesData.routes.map((r) => [r.id, r.kind])),
      defaultAdapter: defaultAdapterOf(routesData, routesFailed),
    }),
    [detectData, detectFailed, routesData, routesFailed],
  );
}
