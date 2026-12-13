import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { CREATED, tempDir } from '../journal/__fixtures__/journal-harness.ts';
import { createCliLoginRoute } from '../routes/cli-login/cli-login.ts';
import { OWN_ROUTE_ID } from '../routes/local/own/route/context.ts';
import { createRouteRegistry } from '../routes/registry.ts';
import { bootCore, type BootedCore } from './boot.ts';

/**
 * F-123 (этап 18, ревью): список моделей маршрута читается асинхронно, полка отвечает `null`, пока
 * чтение идёт, а суд слота слияния на `null` закрывается отказом «not read yet». Первый проход суда
 * не должен выпадать на гонку чтения: загрузка дочитывает списки моделей маршрутов ДО того, как
 * дирижёр начнёт судить, а не оставляет это проходу, который сам же чтение и запускает.
 */

const booted: BootedCore[] = [];
afterEach(async () => {
  for (const core of booted.splice(0)) await core.stop();
});

const SLOW = 'slow';
const ROUTE_ID = `cli-login:${SLOW}`;

/** Маршрут с медленным чтением списка моделей: ответ приходит заметно позже запуска. */
function slowRoute() {
  const base = createCliLoginRoute({ id: SLOW });
  return {
    ...base,
    read: {
      ...base.read,
      models: async () => {
        await new Promise((r) => setTimeout(r, 120));
        return { value: [{ id: 'slow-model' }] };
      },
    },
  } as unknown as ReturnType<typeof createCliLoginRoute>;
}

/** Маршрут вида `local` с заданным id: считает чтения списка моделей, ответ — одна модель. */
function localRoute(id: string, reads: { count: number }) {
  const base = createCliLoginRoute({ id: 'local-probe' });
  return {
    ...base,
    id,
    kind: 'local',
    read: {
      ...base.read,
      models: async () => {
        reads.count += 1;
        return { value: [{ id: 'local-model' }] };
      },
    },
  } as unknown as ReturnType<typeof createCliLoginRoute>;
}

describe('boot: model lists are read before the first court pass', () => {
  it('F-197/198: boot warms the own local server only; a user-listed local server (local:user:*) is not polled at boot', async () => {
    const userReads = { count: 0 };
    const ownReads = { count: 0 };
    const core = await bootCore({
      home: join(tempDir('served-warm-local-core-'), 'core'),
      build: 'served-warm-local-test',
      loop: false,
      routes: createRouteRegistry([
        localRoute(OWN_ROUTE_ID, ownReads),
        localRoute('local:user:srv', userReads),
      ]),
    });
    booted.push(core);
    expect(ownReads.count).toBeGreaterThanOrEqual(1);
    expect(userReads.count).toBe(0);
  });

  it('the first routingEnv after boot already carries the served models of a slow route', async () => {
    const core = await bootCore({
      home: join(tempDir('served-warm-core-'), 'core'),
      build: 'served-warm-test',
      loop: false,
      routes: createRouteRegistry([slowRoute()]),
    });
    booted.push(core);
    const task = await core.registry.create({
      ...CREATED,
      allowedRoutes: [
        { adapter: 'claude', route: { kind: 'cli-login', id: ROUTE_ID }, modelPattern: '*' },
      ],
    });
    const served = core.economy.routingEnv!(task).tier?.servedModels;
    // Сразу, без ожидания: ответ прочитанным, не «ещё не прочитано».
    expect(served!(ROUTE_ID)).toEqual(['slow-model']);
  });
});
