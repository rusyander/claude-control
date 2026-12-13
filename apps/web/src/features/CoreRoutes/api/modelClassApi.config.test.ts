import { describe, it, vi } from 'vitest';
import type { QueryObserverOptions } from '@tanstack/react-query';
import { expectConfigErrorHeals } from '@shared/api/coreConfigQuery.testkit';

/** F-99: красная ошибка настройки на экране маршрутов уходит сама после сбоя. */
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

const { useRoutesConfig } = await import('./modelClassApi');

describe('F-99: настройка ядра на экране маршрутов', () => {
  it('два отказа подряд — через 10 с ошибка ушла сама', async () => {
    useRoutesConfig();
    await expectConfigErrorHeals(() => captured!, coreGet);
  });
});
