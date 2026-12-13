import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * Стартовая пауза сторожа стенда. 2026-12-12 после перезагрузки Windows холодный подъём
 * затянулся: на 90-й секунде молчащий порт сочли смертью, и перезапуск оставил прежний
 * vite жить и занимать порт. Часы подменены числами — это ось времени, а не таймеры.
 */
const MODULE = resolve(__dirname, '../../../../tools/keepalive-grace.mjs');

type Grace = {
  now: number;
  startedAt: number;
  bootAt: number;
  childAlive: boolean;
  answered: boolean;
};
const grace = (await import(pathToFileURL(MODULE).href)) as {
  BASE_GRACE_MS: number;
  COLD_BOOT_WINDOW_MS: number;
  startedColdBoot: (startedAt: number, bootAt: number) => boolean;
  graceMs: (o: { coldBoot: boolean; childAlive: boolean; answered: boolean }) => number;
  withinGrace: (o: Grace) => boolean;
};

const BOOT = Date.UTC(2026, 11, 12, 16, 30, 0);
const sec = (n: number) => n * 1000;
/** Сторож стартовал через 5 с после загрузки, половина — через 48 с (как в журнале). */
const ONLINE: Grace = {
  now: 0,
  startedAt: BOOT + sec(48),
  bootAt: BOOT,
  childAlive: true,
  answered: false,
};
const at = (afterStart: number, over: Partial<Grace> = {}): Grace => ({
  ...ONLINE,
  ...over,
  now: (over.startedAt ?? ONLINE.startedAt) + sec(afterStart),
});

describe('startedColdBoot', () => {
  it('старт в первые минуты после загрузки — холодный, позже — обычный', () => {
    expect(grace.startedColdBoot(BOOT + sec(48), BOOT)).toBe(true);
    expect(grace.startedColdBoot(BOOT + grace.COLD_BOOT_WINDOW_MS - 1, BOOT)).toBe(true);
    expect(grace.startedColdBoot(BOOT + grace.COLD_BOOT_WINDOW_MS, BOOT)).toBe(false);
  });
});

describe('withinGrace — стартовая пауза', () => {
  it('прежнее поведение (90 с) для старта в разгар дня: ответившая и вышедшая половины', () => {
    const day = { startedAt: BOOT + 3 * 3_600_000, answered: true, childAlive: true };
    expect(grace.withinGrace(at(89, day))).toBe(true);
    expect(grace.withinGrace(at(90, day))).toBe(false);
    const dead = { startedAt: BOOT + 3 * 3_600_000, answered: false, childAlive: false };
    expect(grace.withinGrace(at(91, dead))).toBe(false);
  });

  it('инцидент: холодная загрузка, 5178 молчит на 130-й секунде, процесс жив — ещё старт', () => {
    // Раньше: 130 с > 90 с, две тишины подряд — перезапуск (журнал 16:37:38).
    expect(grace.withinGrace(at(130))).toBe(true);
    expect(grace.withinGrace(at(599))).toBe(true);
  });

  it('предел есть: зависший старт всё же перезапускается', () => {
    expect(grace.withinGrace(at(600))).toBe(false);
    expect(grace.withinGrace(at(239, { startedAt: BOOT + 3_600_000 }))).toBe(true);
    expect(grace.withinGrace(at(240, { startedAt: BOOT + 3_600_000 }))).toBe(false);
  });

  it('холодная загрузка, но процесс уже вышел: ждём обычную длинную паузу, не 10 минут', () => {
    expect(grace.withinGrace(at(179, { childAlive: false }))).toBe(true);
    expect(grace.withinGrace(at(180, { childAlive: false }))).toBe(false);
  });

  it('половина, уже отвечавшая и замолчавшая сразу после загрузки: пауза холодного старта', () => {
    expect(grace.withinGrace(at(100, { answered: true }))).toBe(true);
    expect(grace.withinGrace(at(180, { answered: true }))).toBe(false);
  });

  it('F-366: часы ушли назад (запуск «в будущем») — пауза не вечная, как у запуска без отметки', () => {
    // Дальше допуска на поправку часов (5 с, F-432): запуск «в будущем» возраста не доказывает.
    expect(grace.withinGrace(at(-6))).toBe(false);
    expect(grace.withinGrace(at(-3600, { answered: true, childAlive: false }))).toBe(false);
    // В пределах допуска пауза обычная, а не вечная: возраст считается от нуля.
    expect(grace.withinGrace(at(-1))).toBe(true);
    expect(grace.withinGrace(at(240, { startedAt: BOOT + 3_600_000 }))).toBe(false);
  });

  it('нет момента запуска (стенд взят под наблюдение) — паузы нет', () => {
    expect(grace.withinGrace({ ...at(1), startedAt: 0 })).toBe(false);
  });
});
