import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { tempDir } from '../journal/__fixtures__/journal-harness.ts';
import { layoutOf } from '../platform/core-home.ts';
import { bootCore, type BootedCore } from './boot.ts';

/**
 * F-184: экран классов маршрутов, пока таблицы выученного в памяти нет, перечитывал каталог задач
 * на каждый GET. Загрузка отдаёт экрану чтение под `throttledRead`: несколько запросов подряд —
 * не больше одного чтения. Ядро настоящее; подделана граница диска — `readLearned` отвечает «не
 * прочиталось» и считает вызовы (иначе таблица после первого чтения всегда в памяти).
 */

const reads = vi.hoisted(() => ({ count: 0 }));

vi.mock('../economy/learned/index.ts', async (importOriginal) => {
  const real = await importOriginal<typeof import('../economy/learned/index.ts')>();
  return {
    ...real,
    readLearned: () => {
      reads.count += 1;
      return Promise.resolve({ unknown: 'test: the task catalogue is unreadable' });
    },
  };
});

const booted: BootedCore[] = [];
afterEach(async () => {
  for (const core of booted.splice(0)) await core.stop();
});

describe('boot: the route classes screen reads the learned table once per window (F-184)', () => {
  it('three GET /v1/routes in a row cost at most one read of the history', async () => {
    const home = join(tempDir('boot-route-table-'), 'core');
    const core = await bootCore({ home, build: 'route-table-test', loop: false });
    booted.push(core);
    const token = readFileSync(layoutOf(home).token, 'utf8').trim();
    const before = reads.count;
    // Часы замораживаются: «одно чтение» не зависит от того, уложились ли три запроса в окно (F-194).
    const frozen = performance.now();
    const clock = vi.spyOn(performance, 'now').mockReturnValue(frozen);
    try {
      for (let i = 0; i < 3; i += 1) {
        const res = await fetch(`${core.url}/v1/routes`, {
          headers: { authorization: `Bearer ${token}` },
        });
        expect(res.status).toBe(200);
        await res.text();
      }
    } finally {
      clock.mockRestore();
    }
    expect(reads.count - before).toBeLessThanOrEqual(1);
    expect(reads.count - before).toBeGreaterThanOrEqual(1);
  });

  it('F-19: a history that cannot be read leaves the rings out, not an empty list', async () => {
    const home = join(tempDir('boot-route-rings-'), 'core');
    const core = await bootCore({ home, build: 'route-rings-test', loop: false });
    booted.push(core);
    const token = readFileSync(layoutOf(home).token, 'utf8').trim();
    const res = await fetch(`${core.url}/v1/routes`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { routes: unknown[]; rings?: unknown };
    expect(Array.isArray(body.routes)).toBe(true);
    expect(body.rings).toBeUndefined();
  });
});
