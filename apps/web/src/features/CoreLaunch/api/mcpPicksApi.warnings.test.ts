import { describe, it, vi } from 'vitest';
import { expectNoWideningToast } from '@shared/ui/config-warnings/configWarnings.testkit';

/**
 * Расширение настройки при записи выбора MCP показывает карточка под кнопкой
 * (`McpPicksCard.warnings.test.tsx`); сама запись тоста о нём не даёт — одно место на экране.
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

const api = await import('./mcpPicksApi');
const onSuccess = () => captured?.onSuccess as ((reply: never) => unknown) | undefined;

describe('запись выбора MCP: расширение настройки показывает карточка, не тост', () => {
  it('useSavePicks: ответ с расширением тоста не даёт', async () => {
    api.useSavePicks();
    await expectNoWideningToast(onSuccess());
  });
});
