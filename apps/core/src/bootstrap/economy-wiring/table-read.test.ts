import { describe, expect, it, vi } from 'vitest';
import { throttledRead } from './table-read.ts';

describe('F-184 throttledRead: one read for the waiting, not more than once per window', () => {
  it('concurrent callers share one read; an empty answer holds for the window, then reads again', async () => {
    let reads = 0;
    let clock = 0;
    const get = throttledRead(
      async () => {
        reads += 1;
        return null;
      },
      { now: () => clock, ttlMs: 100 },
    );
    await Promise.all([get(), get(), get()]);
    expect(reads).toBe(1);
    clock = 50;
    await get();
    expect(reads).toBe(1);
    clock = 150;
    await get();
    expect(reads).toBe(2);
  });

  it('F-196: the default clock is monotonic — a wall-clock jump back does not hold the cache, a jump forward does not expire it', async () => {
    let reads = 0;
    const get = throttledRead(async () => {
      reads += 1;
      return 1;
    });
    const wall = vi.spyOn(Date, 'now');
    try {
      wall.mockReturnValue(1_000_000);
      await get();
      // Стенные часы ушли на час вперёд (синхронизация, переход): окно не истекло.
      wall.mockReturnValue(1_000_000 + 3_600_000);
      await get();
      expect(reads).toBe(1);
      // И на сутки назад: кэш не держится до догоняния.
      wall.mockReturnValue(1_000_000 - 86_400_000);
      await get();
      expect(reads).toBe(1);
    } finally {
      wall.mockRestore();
    }
    // Контроль: монотонные часы идут — после окна чтение повторяется.
    const clock = vi.spyOn(performance, 'now');
    try {
      clock.mockReturnValue(0);
      const again = throttledRead(async () => (reads += 1));
      await again();
      clock.mockReturnValue(20_000);
      await again();
      expect(reads).toBe(3);
    } finally {
      clock.mockRestore();
    }
  });

  it('a failed read answers null and does not stick in flight', async () => {
    let fail = true;
    let clock = 0;
    const get = throttledRead(
      async () => {
        if (fail) throw new Error('disk');
        return 7;
      },
      { now: () => clock, ttlMs: 10 },
    );
    expect(await get()).toBeNull();
    fail = false;
    clock = 20;
    expect(await get()).toBe(7);
  });
});
