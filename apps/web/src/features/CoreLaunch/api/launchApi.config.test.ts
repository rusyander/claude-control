import { describe, it, vi } from 'vitest';
import type { QueryObserverOptions } from '@tanstack/react-query';
import { expectConfigErrorHeals } from '@shared/api/coreConfigQuery.testkit';

/**
 * F-99: красное «Настройка ядра не читается» на экране запуска уходит само после сбоя. Хук вызван
 * как есть, его `useQuery` перехвачен, чтобы получить параметры выборки.
 */
const coreGet = vi.fn();
let captured: QueryObserverOptions | undefined;
vi.mock('@entities/CoreTask', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@entities/CoreTask')>()),
  coreGet: (...args: unknown[]) => coreGet(...args),
}));
vi.mock('@tanstack/react-query', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@tanstack/react-query')>()),
  useQuery: (options: QueryObserverOptions) => ((captured = options), {}),
}));

const { useCoreConfig } = await import('./launchApi');

describe('F-99: настройка ядра на экране запуска', () => {
  it('два отказа подряд — через 10 с ошибка ушла сама', async () => {
    useCoreConfig();
    await expectConfigErrorHeals(() => captured!, coreGet);
  });
});
