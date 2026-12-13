import { useQuery } from '@tanstack/react-query';
import type { LearnedRingsReply, RoutesReply } from '@agentdeck/contracts/core/panel-api';
import { coreGet } from '@entities/CoreTask';
import { queryKeys } from '@shared/api/query-keys';

/**
 * Кольца обучения по классу модели (этап 18, §5): ядро отдаёт их в том же ответе, что маршруты
 * (`GET /v1/routes`, поле `rings`), — тот же ключ запроса и один кэш с разделом маршрутов. Ядро без
 * колец или ответ не пришёл — `undefined`: экран не рисует блок, а не говорит «проб нет».
 */
export function useLearnedRings(): LearnedRingsReply | undefined {
  return useQuery({
    queryKey: queryKeys.core.routes,
    queryFn: () => coreGet<RoutesReply>('/routes'),
    retry: false,
  }).data?.rings;
}
