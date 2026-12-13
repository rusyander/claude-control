/**
 * Потоки vitest под чужой нагрузкой (`vitest-workers.mjs`): занятый процессор — половина свободных
 * ядер, свободный — предел пакета не трогается, предел никогда не выше половины всех ядер.
 *
 *   node --test tools/qa/vitest-workers.test.mjs
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { availableParallelism } from 'node:os';
import { describe, it } from 'node:test';
import { BUSY_FLOOR, busyShare, vitestWorkers, workerCap } from './vitest-workers.mjs';

const snap = (user, idle) => ({ times: { user, nice: 0, sys: 0, irq: 0, idle } });

describe('busyShare', () => {
  it('доля занятого времени между снимками по всем ядрам', () => {
    const before = [snap(0, 0), snap(0, 0)];
    const after = [snap(75, 25), snap(75, 25)];
    assert.equal(busyShare(before, after), 0.75);
  });

  it('без прошедшего времени — ноль, а не деление на ноль', () => {
    assert.equal(busyShare([snap(5, 5)], [snap(5, 5)]), 0);
  });
});

describe('workerCap', () => {
  it('чужие ~9 ядер из 32 — половина свободных 23, то есть 11', () => {
    assert.equal(workerCap(32, 9 / 32), 11);
  });

  it('ниже порога занятости — null, предел решает пакет', () => {
    assert.equal(workerCap(32, BUSY_FLOOR - 0.01), null);
  });

  it('ровно на пороге — уже предел', () => {
    assert.notEqual(workerCap(32, BUSY_FLOOR), null);
  });

  it('всё занято — один поток, не ноль', () => {
    assert.equal(workerCap(32, 1), 1);
  });

  it('одно ядро — не трогается', () => {
    assert.equal(workerCap(1, 0.9), null);
  });

  it('предел не выше половины ядер при любой занятости от порога', () => {
    for (const cores of [2, 4, 8, 16, 32, 64]) {
      for (let share = BUSY_FLOOR; share <= 1; share += 0.05) {
        const cap = workerCap(cores, share);
        assert.ok(cap >= 1 && cap <= cores / 2, `${cores} ядер, занято ${share}: ${cap}`);
      }
    }
  });
});

describe('vitestWorkers', () => {
  it('JUNIT_RUN_VITEST_WORKERS=6 ставит предел без замера', async () => {
    const got = await vitestWorkers({ forced: '6', ms: 0 });
    assert.equal(got.cap, 6);
    assert.match(got.why, /JUNIT_RUN_VITEST_WORKERS=6/);
  });

  it('off выключает предел', async () => {
    assert.equal((await vitestWorkers({ forced: 'off', ms: 0 })).cap, null);
  });

  it('мусор в переменной — обычный замер, а не предел из мусора', async () => {
    const got = await vitestWorkers({ forced: 'много', ms: 50 });
    assert.ok(got.share !== null);
  });

  it('настоящая нагрузка на все ядра читается как занятость и даёт предел', async () => {
    const cores = availableParallelism();
    const burners = Array.from({ length: cores }, () =>
      spawn(process.execPath, ['-e', 'const end = Date.now() + 8000; while (Date.now() < end);'], {
        stdio: 'ignore',
        windowsHide: true,
      }),
    );
    try {
      await new Promise((done) => setTimeout(done, 700));
      const got = await vitestWorkers({ ms: 1000 });
      assert.ok(got.share >= BUSY_FLOOR, `занятость ${got.share}`);
      assert.ok(got.cap !== null && got.cap <= cores / 2, `предел ${got.cap}`);
    } finally {
      for (const child of burners) child.kill();
    }
  });
});
