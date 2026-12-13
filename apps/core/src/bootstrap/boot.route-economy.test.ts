import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { CREATED, tempDir } from '../journal/__fixtures__/journal-harness.ts';
import { createCliLoginRoute } from '../routes/cli-login/cli-login.ts';
import { createRouteRegistry } from '../routes/registry.ts';
import { bootCore, type BootedCore } from './boot.ts';

/**
 * Проводка загрузки вокруг книги окон маршрутов (F-123, ревью этапа 18): экономика ядра
 * (`economy.ready`) дожидается чтений списков моделей, начатых судом, а остановка ядра дочитывает
 * их до закрытия дома. Ядро настоящее (`bootCore`), подделан только маршрут с медленным чтением
 * списка моделей — вид `gateway`, чтобы загрузка не грела его сама (греются вход CLI, свой и заглушка).
 */

const booted: BootedCore[] = [];
afterEach(async () => {
  for (const core of booted.splice(0)) await core.stop();
});

const ROUTE_ID = 'cli-login:slow';

function slowGateway(done: { at: number | null }, ms: number) {
  const base = createCliLoginRoute({ id: 'slow' });
  return {
    ...base,
    kind: 'gateway',
    read: {
      ...base.read,
      models: async () => {
        await new Promise((r) => setTimeout(r, ms));
        done.at = Date.now();
        return { value: [{ id: 'slow-model' }] };
      },
    },
  } as unknown as ReturnType<typeof createCliLoginRoute>;
}

async function bootWith(done: { at: number | null }, ms: number) {
  const home = join(tempDir('boot-route-economy-'), 'core');
  const core = await bootCore({
    home,
    build: 'route-economy-test',
    loop: false,
    routes: createRouteRegistry([slowGateway(done, ms)]),
  });
  booted.push(core);
  const task = await core.registry.create({
    ...CREATED,
    allowedRoutes: [
      { adapter: 'claude', route: { kind: 'cli-login', id: ROUTE_ID }, modelPattern: '*' },
    ],
  });
  return { core, task };
}

describe('boot: reads of route model lists are awaited by the economy and by stop (F-123)', () => {
  it('economy.ready waits for the read the first routingEnv started: the list is served right after', async () => {
    const done = { at: null as number | null };
    const { core, task } = await bootWith(done, 200);
    const served = core.economy.routingEnv!(task).tier?.servedModels;
    // Маршрут не греется загрузкой: первый суд видит «ещё не прочитано» и сам начинает чтение.
    expect(served!(ROUTE_ID)).toBeNull();
    await core.economy.ready!(task);
    expect(served!(ROUTE_ID)).toEqual(['slow-model']);
  });

  it('stop does not return before a started read is finished', async () => {
    const done = { at: null as number | null };
    const { core, task } = await bootWith(done, 400);
    core.economy.routingEnv!(task).tier?.servedModels?.(ROUTE_ID);
    expect(done.at).toBeNull();
    await core.stop();
    expect(done.at).not.toBeNull();
  });
});
