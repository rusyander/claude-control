import { afterEach, describe, expect, it } from 'vitest';
import { makeHarness, type Harness } from './__fixtures__/harness.ts';

/**
 * Стенд проверок: `release()` отпускает раннер режима `held` и тогда, когда следующий `mode()` вызван
 * раньше, чем раннер опросил файл (F-250). Иначе новый режим стирал файл отпускания, и держатель
 * ждал свои 30 с.
 */

const open: Harness[] = [];
afterEach(() => {
  for (const h of open.splice(0)) h.close();
});

async function runnerStarted(h: Harness): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (h.spawns().length === 0) {
    if (Date.now() > deadline) throw new Error('the runner never started');
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

describe('check harness: release of a held runner', () => {
  it('release() before the next mode() still frees the runner started under the previous mode', async () => {
    const h = await makeHarness({ slots: 2 });
    open.push(h);
    h.mode('held');
    const done = h.service.requestCheck(h.req({ selection: ['holder'] }));
    await runnerStarted(h);
    h.release();
    h.mode('pass');
    const outcome = await Promise.race([
      done.then(() => 'finished'),
      new Promise<string>((resolve) => setTimeout(() => resolve('still held'), 8_000)),
    ]);
    expect(outcome).toBe('finished');
  }, 20_000);
});
