import { describe, it, vi } from 'vitest';
import {
  expectNoWideningNoise,
  expectWideningNamed,
} from '@shared/ui/config-warnings/configWarnings.testkit';

/** F-102: запись источников входящих называет расширение настройки */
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

const api = await import('./inboxApi');
const onSuccess = () => captured?.onSuccess as ((reply: never) => unknown) | undefined;

describe('F-102: запись источников входящих называет расширение настройки', () => {
  it('useSaveInbox: the widening the core named reaches the person', async () => {
    api.useSaveInbox();
    await expectWideningNamed(onSuccess());
  });

  it('useSaveInbox: a write that widened nothing stays quiet', async () => {
    api.useSaveInbox();
    await expectNoWideningNoise(onSuccess());
  });
});
