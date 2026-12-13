import { queryKeys } from './query-keys';

/** Через сколько настройка перезапрашивается, пока последний ответ — ошибка. */
export const CONFIG_ERROR_REFETCH_MS = 10_000;

/**
 * Параметры запроса настройки ядра — ОДНИ на все экраны, которые её читают (запуск, маршруты, том,
 * экономия, Telegram, входящие доски). Ключ запроса общий, поэтому кэш один, а параметры обязаны
 * совпадать: один медленный ответ ядра под нагрузкой оставлял красное «Настройка ядра не читается»
 * до перезагрузки страницы — повтора не было, а перезапрос по фокусу в панели выключен. Теперь один
 * повтор и перезапрос раз в 10 с, пока висит ошибка. Чтение ядра (`coreGet`) приходит параметром:
 * общий слой сущностей ядра не видит. Новая копия запроса берёт параметры отсюда, не пишет свои.
 */
export function coreConfigQueryOptions<T>(coreGet: (path: '/config') => Promise<T>) {
  return {
    queryKey: queryKeys.core.config,
    queryFn: () => coreGet('/config'),
    retry: 1,
    refetchInterval: (query: { state: { status: string } }): number | false =>
      query.state.status === 'error' ? CONFIG_ERROR_REFETCH_MS : false,
    meta: { silentError: true },
  };
}
