import { describe, it, vi } from 'vitest';
import {
  expectNoWideningNoise,
  expectWideningNamed,
} from '@shared/ui/config-warnings/configWarnings.testkit';

/** F-102: запись пути CLI называет расширение настройки */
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

const api = await import('./launchApi');
const onSuccess = () => captured?.onSuccess as ((reply: never) => unknown) | undefined;

describe('F-102: запись пути CLI называет расширение настройки', () => {
  it('useSaveCliPath: the widening the core named reaches the person', async () => {
    api.useSaveCliPath();
    await expectWideningNamed(onSuccess());
  });

  it('useSaveCliPath: a write that widened nothing stays quiet', async () => {
    api.useSaveCliPath();
    await expectNoWideningNoise(onSuccess());
  });
});
