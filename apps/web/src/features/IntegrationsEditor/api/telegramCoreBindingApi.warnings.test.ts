import { describe, it, vi } from 'vitest';
import { expectNoWideningToast } from '@shared/ui/config-warnings/configWarnings.testkit';

/**
 * Расширение настройки при записях Telegram показывают строки под переключателем и под полем
 * репозиториев (`TelegramCoreBinding.warnings.test.tsx`); сами записи тоста о нём не дают.
 */
let captured: { onSuccess?: (reply: never) => unknown } | undefined;
vi.mock('@tanstack/react-query', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@tanstack/react-query')>()),
  useMutation: (options: typeof captured) => ((captured = options), {}),
  useQueryClient: () => ({
    setQueryData: vi.fn(),
    invalidateQueries: vi.fn(),
    cancelQueries: vi.fn(),
  }),
}));

const api = await import('./telegramCoreBindingApi');
const onSuccess = () => captured?.onSuccess as ((reply: never) => unknown) | undefined;

describe('записи Telegram: расширение настройки показывает карточка, не тост', () => {
  it('useSetTelegramCoreOwner: ответ с расширением тоста не даёт', async () => {
    api.useSetTelegramCoreOwner();
    await expectNoWideningToast(onSuccess());
  });

  it('useSetTelegramRepos: ответ с расширением тоста не даёт', async () => {
    api.useSetTelegramRepos();
    await expectNoWideningToast(onSuccess());
  });
});
