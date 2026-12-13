import { describe, expect, it } from 'vitest';
import { createRouteWindows, settledWithin, warmServedModels } from './route-windows.ts';

/** F-123: дочитывание списков моделей до первого суда — с пределом ожидания. */

const routeReading = (ms: number) =>
  ({
    read: {
      models: async () => {
        await new Promise((r) => setTimeout(r, ms));
        return { value: [{ id: 'm' }] };
      },
    },
  }) as never;

describe('warmServedModels', () => {
  it('waits for a slow read, then the shelf answers the list at once', async () => {
    const w = createRouteWindows({ routeOf: () => routeReading(60), now: () => 0 });
    await warmServedModels(w, ['x']);
    expect(w.modelsOf('x')).toEqual(['m']);
  });

  it('a route that does not answer within the bound does not hold the boot; it is judged later', async () => {
    // Чтение держится, пока тест его не отпустит: возврат из `warmServedModels` при ещё идущем
    // чтении и есть срабатывание предела — без стенных часов (F-243).
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const route = {
      read: {
        models: async () => {
          await held;
          return { value: [{ id: 'm' }] };
        },
      },
    } as never;
    const w = createRouteWindows({ routeOf: () => route, now: () => 0 });
    await warmServedModels(w, ['x'], 30);
    expect(w.modelsOf('x')).toBeNull();
    release();
    await w.settled();
    expect(w.modelsOf('x')).toEqual(['m']);
  });
});

describe('settledWithin (F-144, F-161: the stop waits for reads only up to a bound)', () => {
  it('a read that never answers: false once the bound runs out, the caller goes on', async () => {
    expect(await settledWithin(new Promise(() => {}), 20)).toBe(false);
  });

  it('a read that answers before the bound: true', async () => {
    expect(await settledWithin(Promise.resolve(), 60_000)).toBe(true);
  });
});
