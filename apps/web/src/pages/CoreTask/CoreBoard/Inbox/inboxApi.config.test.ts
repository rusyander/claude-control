import { QueryClient, QueryObserver, environmentManager } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const coreGet = vi.fn();
vi.mock('@entities/CoreTask', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@entities/CoreTask')>()),
  coreGet: (...args: unknown[]) => coreGet(...args),
}));

const { coreConfigQueryOptions, CONFIG_ERROR_REFETCH_MS } =
  await import('@shared/api/coreConfigQuery');
const inboxConfigQuery = () => coreConfigQueryOptions((path) => coreGet(path));

/**
 * Строка «Входящие из трекера»: один неудачный ответ ядра не должен оставлять красную ошибку до
 * перезагрузки страницы. Настоящий QueryObserver React Query, подменено только сетевое чтение ядра.
 */
describe('настройка ядра для входящих доски', () => {
  let client: QueryClient;
  beforeEach(() => {
    // В node без window React Query считает себя сервером и таймеров перезапроса не заводит; в
    // браузере панели они есть — здесь среда объявлена браузером.
    environmentManager.setIsServer(() => false);
    vi.useFakeTimers();
    coreGet.mockReset();
    client = new QueryClient({ defaultOptions: { queries: { retryDelay: 0 } } });
  });
  afterEach(() => {
    client.clear();
    vi.useRealTimers();
    environmentManager.setIsServer(() => typeof window === 'undefined');
  });

  it('ядро ответило ошибкой дважды подряд — через 10 с настройка перечитана и ошибка ушла', async () => {
    coreGet
      .mockRejectedValueOnce(new Error('Ядро задач не отвечает'))
      .mockRejectedValueOnce(new Error('Ядро задач не отвечает'))
      .mockResolvedValue({ doc: { v: 1 }, etag: 'e1' });
    const observer = new QueryObserver(client, inboxConfigQuery());
    const unsubscribe = observer.subscribe(() => {});

    await vi.advanceTimersByTimeAsync(50);
    expect(observer.getCurrentResult().status).toBe('error');

    await vi.advanceTimersByTimeAsync(CONFIG_ERROR_REFETCH_MS);
    expect(observer.getCurrentResult().status).toBe('success');
    expect(observer.getCurrentResult().data).toEqual({ doc: { v: 1 }, etag: 'e1' });
    unsubscribe();
  });

  it('одиночный сбой закрывается повтором (здесь задержка повтора 0), ошибка не показывается', async () => {
    coreGet
      .mockRejectedValueOnce(new Error('Ядро задач не отвечает'))
      .mockResolvedValue({ doc: { v: 1 }, etag: 'e1' });
    const observer = new QueryObserver(client, inboxConfigQuery());
    const unsubscribe = observer.subscribe(() => {});

    await vi.advanceTimersByTimeAsync(50);
    expect(observer.getCurrentResult().status).toBe('success');
    expect(coreGet).toHaveBeenCalledTimes(2);
    unsubscribe();
  });

  it('успешный ответ не перезапрашивается по таймеру', async () => {
    coreGet.mockResolvedValue({ doc: { v: 1 }, etag: 'e1' });
    const observer = new QueryObserver(client, inboxConfigQuery());
    const unsubscribe = observer.subscribe(() => {});

    await vi.advanceTimersByTimeAsync(CONFIG_ERROR_REFETCH_MS * 3);
    expect(coreGet).toHaveBeenCalledTimes(1);
    unsubscribe();
  });
});
