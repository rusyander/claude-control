import { describe, it, vi } from 'vitest';
import type { QueryObserverOptions } from '@tanstack/react-query';
import { expectConfigErrorHeals } from '@shared/api/coreConfigQuery.testkit';

/** F-99: ошибка чтения настройки у поля репозиториев `/task` уходит сама после сбоя. */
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

const { useTelegramCoreConfig } = await import('./telegramCoreBindingApi');

describe('F-99: настройка ядра у поля репозиториев Telegram', () => {
  it('два отказа подряд — через 10 с ошибка ушла сама', async () => {
    useTelegramCoreConfig(true);
    await expectConfigErrorHeals(() => captured!, coreGet);
  });
});
