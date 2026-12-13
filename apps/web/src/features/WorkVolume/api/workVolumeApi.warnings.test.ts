import { describe, it, vi } from 'vitest';
import { expectNoWideningToast } from '@shared/ui/config-warnings/configWarnings.testkit';

/**
 * Расширение настройки при записи тома показывает карточка под переключателем
 * (`WorkVolumeCard.warnings.test.tsx`); сама запись тоста о нём не даёт — одно место на экране.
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

const api = await import('./workVolumeApi');
const onSuccess = () => captured?.onSuccess as ((reply: never) => unknown) | undefined;

describe('запись тома: расширение настройки показывает карточка, не тост', () => {
  it('useSaveWorkVolume: ответ с расширением тоста не даёт', async () => {
    api.useSaveWorkVolume();
    await expectNoWideningToast(onSuccess());
  });
});
