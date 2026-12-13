import { QueryClient, QueryObserver, environmentManager } from '@tanstack/react-query';
import type { QueryObserverOptions } from '@tanstack/react-query';
import { expect, vi } from 'vitest';

/**
 * Общая проверка копий запроса настройки ядра (F-99): два отказа подряд — и через 10 с красная
 * ошибка уходит сама, без перемонтирования экрана. Настоящий `QueryObserver` с параметрами, которые
 * отдал сам хук; подменено только сетевое чтение ядра (`coreGet`). Числа 10 с и «один повтор»
 * названы здесь литералами: это обещание экрану, а не пересказ константы.
 */
export async function expectConfigErrorHeals(
  options: () => QueryObserverOptions,
  coreGet: ReturnType<typeof vi.fn>,
): Promise<void> {
  // В node без window React Query считает себя сервером и таймеров перезапроса не заводит.
  environmentManager.setIsServer(() => false);
  vi.useFakeTimers();
  coreGet.mockReset();
  coreGet
    .mockRejectedValueOnce(new Error('Ядро задач не отвечает'))
    .mockRejectedValueOnce(new Error('Ядро задач не отвечает'))
    .mockResolvedValue({ doc: { v: 1 }, digest: 'd' });
  const client = new QueryClient({ defaultOptions: { queries: { retryDelay: 0 } } });
  try {
    const observer = new QueryObserver(client, options());
    const unsubscribe = observer.subscribe(() => {});
    await vi.advanceTimersByTimeAsync(50);
    expect(observer.getCurrentResult().status).toBe('error');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(observer.getCurrentResult().status).toBe('success');
    unsubscribe();
  } finally {
    client.clear();
    vi.useRealTimers();
    environmentManager.setIsServer(() => typeof window === 'undefined');
  }
}
