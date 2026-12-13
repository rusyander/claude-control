import { describe, expect, it, vi } from 'vitest';
import { staticCheckPort } from './__fixtures__/delegation-static-checks.ts';
import { STAND_REGISTRY } from './__fixtures__/delegation-stand.ts';

/**
 * Вход проверок стенда (F-263): сборка службы идёт сразу, а `service()` зовут позже. Отказ сборки до
 * первого вызова не становится необработанным отказом промиса (его поймал бы прогон vitest как
 * «Unhandled Rejection» и уронил посторонний тест) — он виден там, где ждут службу.
 */

vi.mock('../../platform/process-identity.ts', async (original) => ({
  ...(await original<typeof import('../../platform/process-identity.ts')>()),
  identityOfPid: async () => ({ error: 'unreadable' }),
}));

describe('delegation stand: the checks port (F-263)', () => {
  it('a build failure before the first service() call surfaces at service(), not as an unhandled rejection', async () => {
    const port = staticCheckPort(() => null as never, STAND_REGISTRY);
    // Даём сборке отказать до того, как кто-то ждёт `ready`.
    await new Promise((r) => setTimeout(r, 50));
    await expect(port.service()).rejects.toThrow('own process identity unreadable');
  });
});
