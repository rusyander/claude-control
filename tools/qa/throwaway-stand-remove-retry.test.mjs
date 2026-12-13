/**
 * Удаление каталога стенда не сдаётся на первом EBUSY (s13: красный прогон «1 из 5» — каталог держал
 * уже вышедший процесс, пока Windows не отпустил дескриптор): повтор с ограничением по сроку, между
 * попытками — поиск оставшихся процессов стенда.
 *
 *   node --test tools/qa/throwaway-stand-remove-retry.test.mjs
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { removeWithRetry } from './throwaway-stand.mjs';

const dirs = [];
const pids = new Set();
after(() => {
  for (const pid of pids) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // Уже вышел.
    }
  }
  for (const dir of dirs)
    rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
});

describe('removeWithRetry', () => {
  it(
    'каталог, который 3 с держит живой процесс (рабочий каталог), удаляется без ошибки, когда тот выйдет; между попытками идёт поиск',
    // На POSIX рабочий каталог процесса удалению не мешает: там проверять нечего.
    { skip: process.platform !== 'win32' && 'рабочий каталог держит удаление только на Windows' },
    async () => {
      const root = mkdtempSync(join(tmpdir(), 'adk-retry-'));
      dirs.push(root);
      const held = join(root, 'held');
      mkdirSync(held);
      const holder = spawn(
        process.execPath,
        ['-e', "process.stdout.write('ready'); setTimeout(() => process.exit(0), 3000)"],
        { cwd: held, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true },
      );
      pids.add(holder.pid);
      // Рабочий каталог занимает процесс при своём старте, а не при `spawn`: ждём его первого слова.
      await new Promise((ready) => holder.stdout.once('data', ready));
      // Пока держит — удаление действительно не проходит (иначе проверка ничего не доказывает).
      assert.throws(() => rmSync(root, { recursive: true }), /EBUSY|EPERM|ENOTEMPTY/);
      let sweeps = 0;

      const started = Date.now();
      const result = await removeWithRetry(() => rmSync(root, { recursive: true }), {
        sweep: () => {
          sweeps += 1;
          return [];
        },
      });

      assert.equal(result.removeError, undefined, `not removed: ${result.removeError}`);
      assert.equal(existsSync(root), false);
      assert.ok(sweeps >= 1, 'the owned-process sweep did not run between attempts');
      assert.ok(Date.now() - started >= 1_000, 'removed before the holder could have exited');
    },
  );

  it('не вышло за весь срок — возвращается последняя причина, число попыток ограничено сроком', async () => {
    let clock = 0;
    let attempts = 0;
    let sweeps = 0;
    const pauses = [];
    const result = await removeWithRetry(
      () => {
        attempts += 1;
        throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
      },
      {
        budgetMs: 10_000,
        clock: () => clock,
        pause: async (ms) => {
          pauses.push(ms);
          clock += ms;
        },
        sweep: () => {
          sweeps += 1;
          return [{ role: 'stand', pid: 1, why: 'x' }];
        },
      },
    );

    assert.match(result.removeError, /EBUSY/);
    assert.deepEqual(result.ownedLeft, [{ role: 'stand', pid: 1, why: 'x' }]);
    // Пауза растёт 250 → 500 → 1000 → 1500 и держится на 1500; всего — не дольше срока.
    assert.deepEqual(pauses.slice(0, 5), [250, 500, 1000, 1500, 1500]);
    assert.ok(clock >= 10_000 && clock < 10_000 + 1_500, `waited ${clock} ms`);
    assert.equal(attempts, pauses.length + 1);
    assert.equal(sweeps, pauses.length);
  });

  it('удалось с первой попытки — ни паузы, ни поиска', async () => {
    let swept = false;
    const result = await removeWithRetry(() => undefined, {
      sweep: () => {
        swept = true;
        return [];
      },
      pause: async () => assert.fail('paused after a successful removal'),
    });
    assert.deepEqual(result, { ownedLeft: undefined });
    assert.equal(swept, false);
  });
});
