import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { CREATED, tempDir } from '../journal/__fixtures__/journal-harness.ts';
import { createCliLoginRoute } from '../routes/cli-login/cli-login.ts';
import { createRouteRegistry } from '../routes/registry.ts';
import { bootCore } from './boot.ts';
import { STOP_READS_MS } from './route-windows.ts';

/**
 * F-144, F-161: остановка ядра ждала чтения окон и списков моделей маршрутов без своего предела —
 * платный маршрут, чьё чтение не отвечает (контур молчит, хост звеньев завис), держал `api.close()`
 * и закрытие журнала на срок чтения, а маршрут без своего срока — вечно. Теперь ожидание
 * ограничено тем же порядком, что на старте, а недочитанное называется в журнале ядра.
 * Ядро настоящее; маршрут — настоящий вход CLI, у которого чтение списка моделей не отвечает, а вид
 * `api-key` не греется при загрузке: чтение начинает первый суд задачи, как у платных маршрутов.
 */

const ID = 'cli-login:hang';

function hangingRoute() {
  const base = createCliLoginRoute({ id: 'hang' });
  return {
    ...base,
    kind: 'api-key',
    read: { ...base.read, models: () => new Promise<never>(() => {}) },
  } as unknown as ReturnType<typeof createCliLoginRoute>;
}

describe('boot: stopping the core does not wait for a read that never answers', () => {
  it('a model-list read of a paid route is pending at stop: stop returns after the bound, not never', async () => {
    const core = await bootCore({
      home: join(tempDir('stop-reads-core-'), 'core'),
      build: 'stop-reads-test',
      loop: false,
      routes: createRouteRegistry([hangingRoute()]),
    });
    const task = await core.registry.create({
      ...CREATED,
      allowedRoutes: [{ adapter: 'claude', route: { kind: 'api-key', id: ID }, modelPattern: '*' }],
    });
    // Первый суд задачи начинает чтение, которое не закончится.
    core.economy.routingEnv!(task).tier?.servedModels?.(ID);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const hung = new Promise<'hung'>((resolve) => {
      timer = setTimeout(() => resolve('hung'), STOP_READS_MS + 12_000);
    });
    const outcome = await Promise.race([core.stop().then(() => 'stopped' as const), hung]);
    clearTimeout(timer);
    expect(outcome).toBe('stopped');
  }, 40_000);
});
