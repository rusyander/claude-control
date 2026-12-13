import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  BASE_GRACE_MS,
  CLOCK_SKEW_MS,
  COLD_BOOT_WINDOW_MS,
  COLD_GRACE_MS,
  COLD_UNANSWERED_GRACE_MS,
  graceMs,
  startedColdBoot,
  UNANSWERED_GRACE_MS,
  withinGrace,
} from './keepalive-grace.mjs';

const BOOT = 1_000_000_000;
const WARM = BOOT + COLD_BOOT_WINDOW_MS + 60_000;

describe('withinGrace', () => {
  it('молодой запуск ещё в паузе, старый — нет', () => {
    const base = { startedAt: WARM, bootAt: BOOT, childAlive: false, answered: true };
    assert.equal(withinGrace({ ...base, now: WARM + BASE_GRACE_MS - 1 }), true);
    assert.equal(withinGrace({ ...base, now: WARM + BASE_GRACE_MS }), false);
  });

  it('живой и ни разу не ответивший ждёт дольше', () => {
    const base = { startedAt: WARM, bootAt: BOOT, childAlive: true, answered: false };
    assert.equal(withinGrace({ ...base, now: WARM + UNANSWERED_GRACE_MS - 1 }), true);
    assert.equal(withinGrace({ ...base, now: WARM + UNANSWERED_GRACE_MS }), false);
  });

  it('F-366: часы ушли назад — запуск «в будущем» не получает вечной паузы', () => {
    const base = { startedAt: WARM, bootAt: BOOT, childAlive: true, answered: false };
    assert.equal(withinGrace({ ...base, now: WARM - CLOCK_SKEW_MS - 1 }), false);
    assert.equal(withinGrace({ ...base, now: WARM - 3_600_000 }), false);
  });

  it('F-432: поправка часов на секунды не лишает свежий запуск паузы, но и не удлиняет её', () => {
    const base = { startedAt: WARM, bootAt: BOOT, childAlive: false, answered: true };
    assert.equal(withinGrace({ ...base, now: WARM - CLOCK_SKEW_MS }), true);
    assert.equal(withinGrace({ ...base, now: WARM - 1 }), true);
    // Возраст отсчитывается от нуля, а не от «будущего» старта: пауза не растягивается на поправку.
    assert.equal(withinGrace({ ...base, now: WARM + BASE_GRACE_MS }), false);
  });

  it('F-431: холодная загрузка — длинные паузы (свой процесс жив/вышел, ответил/нет)', () => {
    const coldStart = BOOT + 60_000;
    const base = { startedAt: coldStart, bootAt: BOOT };
    assert.equal(startedColdBoot(coldStart, BOOT), true);
    assert.equal(
      graceMs({ coldBoot: true, childAlive: true, answered: false }),
      COLD_UNANSWERED_GRACE_MS,
    );
    assert.equal(graceMs({ coldBoot: true, childAlive: false, answered: true }), COLD_GRACE_MS);
    assert.equal(
      graceMs({ coldBoot: false, childAlive: true, answered: false }),
      UNANSWERED_GRACE_MS,
    );
    const alive = { ...base, childAlive: true, answered: false };
    assert.equal(withinGrace({ ...alive, now: coldStart + COLD_UNANSWERED_GRACE_MS - 1 }), true);
    assert.equal(withinGrace({ ...alive, now: coldStart + COLD_UNANSWERED_GRACE_MS }), false);
    const gone = { ...base, childAlive: false, answered: true };
    assert.equal(withinGrace({ ...gone, now: coldStart + COLD_GRACE_MS - 1 }), true);
    assert.equal(withinGrace({ ...gone, now: coldStart + COLD_GRACE_MS }), false);
  });

  it('speedup сжимает время паузы (проверка сторожа процессом)', () => {
    const base = { startedAt: WARM, bootAt: BOOT, childAlive: false, answered: true, speedup: 100 };
    assert.equal(withinGrace({ ...base, now: WARM + BASE_GRACE_MS / 100 - 1 }), true);
    assert.equal(withinGrace({ ...base, now: WARM + BASE_GRACE_MS / 100 }), false);
  });

  it('без отметки запуска паузы нет', () => {
    assert.equal(withinGrace({ now: WARM, startedAt: 0, bootAt: BOOT, childAlive: true }), false);
  });
});
