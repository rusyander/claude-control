import { describe, expect, it } from 'vitest';
import { createRouteWindows, warmServedModels } from './route-windows.ts';

/**
 * F-123: предел ожидания дочитывания списков моделей — потолок, а не пауза: загрузка идёт дальше,
 * как только чтения закончились, не дожидаясь предела.
 */

const quickRoute = {
  read: { models: async () => ({ value: [{ id: 'm' }] }) },
} as never;

describe('warmServedModels returns when the reads are done, not when the bound runs out', () => {
  it('a fast read with a long bound does not wait out the bound', async () => {
    const w = createRouteWindows({ routeOf: () => quickRoute, now: () => 0 });
    // Предел 20 минут: вернулись раньше — значит, не ждали его (на тесте-то срок не наступит никогда).
    await warmServedModels(w, ['x'], 20 * 60_000);
    expect(w.modelsOf('x')).toEqual(['m']);
  });

  it('no route ids: nothing to wait for', async () => {
    const w = createRouteWindows({ routeOf: () => undefined, now: () => 0 });
    await warmServedModels(w, [], 20 * 60_000);
  });
});
