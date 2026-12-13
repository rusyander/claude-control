import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { tempDir } from '../journal/__fixtures__/journal-harness.ts';
import { bootCore } from './boot.ts';

/**
 * Остановка ядра начинается со снятия идущих проверок (`verifier.queue.stop()`): пока ядро держит
 * аренды и журнал задач, процессы проверок и сироты их деревьев не переживают ядро. Настоящая
 * загрузка во временном доме; подменена только обёртка вокруг настоящей остановки очереди — она
 * ждёт 150 мс (как идущее снятие) и помнит, когда закончила. Порядок виден по журналу ядра: заметка
 * `routes.stopped` пишется шагом остановки серверов маршрутов, который в списке шагов стоит позже.
 * Очередь, снятая после него (или не снятая вовсе), краснит тест.
 */

const seen: { calls: number; doneAt?: number } = { calls: 0 };
vi.mock('./verifier-wiring/index.ts', async (importOriginal) => {
  const real = await importOriginal<typeof import('./verifier-wiring/index.ts')>();
  return {
    ...real,
    buildVerifierWiring: (...args: Parameters<typeof real.buildVerifierWiring>) => {
      const wiring = real.buildVerifierWiring(...args);
      const stop = wiring.queue.stop.bind(wiring.queue);
      wiring.queue.stop = async (...rest: Parameters<typeof stop>) => {
        seen.calls += 1;
        await new Promise((r) => setTimeout(r, 150));
        await stop(...rest);
        seen.doneAt = Date.now();
      };
      return wiring;
    },
  };
});

describe('core stop starts with the running checks', () => {
  it('core.stop calls verifier.queue.stop once, and it is finished before the route servers step', async () => {
    const home = join(tempDir('boot-queue-stop-'), 'core');
    const core = await bootCore({ home, build: 'queue-stop-test', loop: false });
    expect(seen.calls).toBe(0);

    await core.stop();

    expect(seen.calls).toBe(1);
    const log = readFileSync(join(home, 'logs', 'core.jsonl'), 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((text) => JSON.parse(text) as { at: number; event: string });
    const routes = log.find((e) => e.event === 'routes.stopped');
    expect(routes).toBeDefined();
    expect(seen.doneAt).toBeDefined();
    expect(seen.doneAt!).toBeLessThanOrEqual(routes!.at);
  }, 60_000);
});
