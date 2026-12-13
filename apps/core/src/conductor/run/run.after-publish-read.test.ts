import { describe, expect, it, vi } from 'vitest';
import { readJournalLines } from '../../journal/read-lines.ts';
import { stand, type Stand } from './__fixtures__/run-harness.ts';
import {
  AFTER_PUBLISH_SIGNAL_AT,
  AFTER_PUBLISH_UNREAD_SIGNAL,
  afterPublishRetryMs,
} from './run.ts';

/**
 * F-35 (разбор 22.11): зона единицы после MR читает журнал целиком (`after-publish-cache.ts`), и
 * сбой этого чтения (EBUSY/EPERM — антивирус держит файл, тот же класс, что F-08) уходил из цикла
 * исполнителя: `loop.failed`, задача стоит до перезапуска ядра. Теперь цикл называет сбой заметкой,
 * не судит ход без зон (их отсутствие суд читает как «открытых требований нет» — закрыл бы единицу
 * ложно) и пробует снова по таймеру.
 * Настоящие: цикл исполнителя, журнал, его чтение вне кэша зон, `decideNext`. Подставлены: сессия
 * модели (`FakePort`), отбор единиц после MR (единица после MR на стенде без деления — иначе стенд
 * строил бы деление и публикацию целиком) и сбой чтения журнала — ровно тот выброс, что даёт
 * `readJournalLines` на отказе ОС, и только из кэша зон (по стеку вызова).
 *
 * @covers conductor/run/run.ts
 */

/** `jammed` — чтения из кэша зон, отказавшие под затором: по нему виден повтор (F-54). */
const jam = vi.hoisted(() => ({
  on: false,
  corrupt: false,
  published: false,
  reads: 0,
  jammed: 0,
}));

vi.mock('../../journal/read-lines.ts', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../journal/read-lines.ts')>();
  const { JournalCorruptError } = await import('../../journal/journal.types.ts');
  return {
    ...real,
    readJournalLines: (dir: string, taskId: string) => {
      if (jam.on && new Error().stack?.includes('after-publish-cache')) {
        jam.jammed += 1;
        if (jam.corrupt) throw new JournalCorruptError(7, 'not JSON');
        throw new Error('journal unreadable: EBUSY: resource busy or locked, open journal.jsonl');
      }
      return real.readJournalLines(dir, taskId);
    },
  };
});

vi.mock('../requirements/after-publish.ts', async (importOriginal) => {
  const real = await importOriginal<typeof import('../requirements/after-publish.ts')>();
  return {
    ...real,
    publishedSplitUnits: () => (jam.published ? ['published-unit'] : []),
    openAfterPublish: () => {
      jam.reads += 1;
      return {};
    },
  };
});

const FEATURE = { id: 'feature', version: 1 };

describe('F-35: a failed journal read in the after-publish zones degrades, the executor loop lives', () => {
  it('F-35 EBUSY on the zones read: noted once, no loop.failed, no decision on missing zones; the read is retried and the step still finishes', async () => {
    const notes: { event: string; data: Record<string, unknown> }[] = [];
    jam.published = true;
    jam.on = true;
    const s = await stand(FEATURE, {
      model: { 'intake:0': 'hold' },
      note: (event, data) => notes.push({ event, data }),
    });
    await s.until(() => notes.some((n) => n.event === 'after-publish.read-failed'));
    expect(notes.filter((n) => n.event === 'loop.failed')).toEqual([]);
    expect(jam.reads).toBe(0);
    // Без зон суд не идёт: шаг не запущен, пока чтение отказывает.
    expect(s.port.sessions.size).toBe(0);
    // Пока чтение отказывает, повтор идёт по таймеру (первый — через секунду), а заметка — одна на
    // полосу сбоев. Повтор виден по числу отказавших чтений, а не по `reads` (те идут после затора).
    const before = jam.jammed;
    await new Promise((r) => setTimeout(r, 1_500));
    expect(jam.jammed).toBeGreaterThan(before);
    expect(notes.filter((n) => n.event === 'after-publish.read-failed')).toHaveLength(1);
    expect(notes.find((n) => n.event === 'after-publish.read-failed')?.data.reason).toMatch(
      /EBUSY/,
    );
    expect(s.port.sessions.size).toBe(0);
    jam.on = false;
    await s.until(() => jam.reads > 0 && s.port.sessions.size === 1);
    const stepId = Object.keys(s.task.state.steps)[0]!;
    s.port.act(stepId, 'claim');
    await s.until(() => s.task.state.steps[stepId]?.outcome !== undefined);
    expect(s.task.state.steps[stepId]?.outcome).toBe('done');
    expect(notes.filter((n) => n.event === 'loop.failed')).toEqual([]);
    // Короткая полоса EBUSY человека не зовёт: строки в журнале нет.
    expect(unreadSignals(s)).toEqual([]);
    jam.published = false;
    await s.stop();
  });

  it('F-30 a corrupt journal (JournalCorruptError, a read no retry fixes): the human sees one after-publish-unread line naming the failure at once, the read is not repeated every second, no loop.failed', async () => {
    const notes: { event: string; data: Record<string, unknown> }[] = [];
    jam.published = true;
    jam.on = true;
    jam.corrupt = true;
    jam.jammed = 0;
    const s = await stand(FEATURE, {
      model: { 'intake:0': 'hold' },
      note: (event, data) => notes.push({ event, data }),
    });
    await s.until(() => unreadSignals(s).length > 0);
    const first = jam.jammed;
    await new Promise((r) => setTimeout(r, 2_500));
    expect(unreadSignals(s)).toEqual([
      expect.stringMatching(
        /^journal read failed \d+ times in a row, the task waits: journal corrupt at line 7: not JSON$/,
      ),
    ]);
    // Своя строка будит цикл ещё одним чтением; дальше — пауза в минуту, а не повтор каждую секунду.
    expect(jam.jammed - first).toBeLessThanOrEqual(1);
    expect(s.port.sessions.size).toBe(0);
    expect(notes.filter((n) => n.event === 'after-publish.read-failed')).toHaveLength(1);
    expect(notes.filter((n) => n.event === 'loop.failed')).toEqual([]);
    jam.on = false;
    jam.corrupt = false;
    jam.published = false;
    await s.stop();
  });
});

describe('F-30 the retry pause of a failing zones read', () => {
  it('F-30 doubles from one second up to a minute; a corrupt journal waits the minute at once', () => {
    expect([1, 2, 3, 4, 5, 6, 7, 8].map((n) => afterPublishRetryMs(n, false))).toEqual([
      1_000, 2_000, 4_000, 8_000, 16_000, 32_000, 60_000, 60_000,
    ]);
    expect(afterPublishRetryMs(1, true)).toBe(60_000);
    expect(AFTER_PUBLISH_SIGNAL_AT).toBe(5);
  });
});

describe('F-30 the signal line and the retry timer of a failing zones read', () => {
  type Note = { event: string; data: Record<string, unknown> };
  const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

  /** Задержки таймера повтора цикла (`setTimeout(wake, …)`): по ним видно, какую паузу он выбрал. */
  function watchRetryTimers(): { delays: number[] } {
    const delays: number[] = [];
    const real = globalThis.setTimeout;
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void, ms?: number) => {
      if (typeof fn === 'function' && fn.name === 'wake') delays.push(ms ?? 0);
      return real(fn, ms);
    }) as typeof setTimeout);
    return { delays };
  }

  /** Стенд с единицей после MR, чьё чтение журнала пока исправно: сессия открыта, цикл ждёт. */
  async function calm(note?: (n: Note) => void): Promise<Stand> {
    jam.published = true;
    jam.on = false;
    jam.corrupt = false;
    jam.jammed = 0;
    const s = await stand(FEATURE, {
      model: { 'intake:0': 'hold' },
      ...(note ? { note: (event, data) => note({ event, data }) } : {}),
    });
    await s.until(() => s.port.sessions.size === 1);
    return s;
  }

  /** Чтение отказывает с этой минуты; новая строка журнала сдвигает `seq`, и кэш читает заново. */
  function jamNow(s: Stand, corrupt: boolean): void {
    jam.on = true;
    jam.corrupt = corrupt;
    s.task.append({
      kind: 'window.state',
      actor: 'core',
      data: { routeId: 'stray', limitKind: 'window', verdict: 'open', resetAt: null },
    });
    s.run.wake();
  }

  async function ended(s: Stand): Promise<void> {
    jam.on = false;
    jam.corrupt = false;
    jam.published = false;
    await s.stop();
    vi.restoreAllMocks();
  }

  it('F-30 a corrupt journal: the line is written at the first failed read, not after the fifth', async () => {
    const s = await calm();
    jamNow(s, true);
    await s.until(() => unreadSignals(s).length > 0);
    expect(unreadSignals(s)[0]).toMatch(/^journal read failed 1 times in a row,/);
    await ended(s);
  });

  it('F-30 a busy journal: the line comes at the fifth failed read in a row, once; a read that goes through re-arms it for the next stretch', async () => {
    const s = await calm();
    const wakes = async (n: number) => {
      for (let i = 0; i < n; i++) {
        s.run.wake();
        await pause(15);
      }
    };
    jamNow(s, false);
    await wakes(3);
    await s.until(() => {
      s.run.wake();
      return unreadSignals(s).length > 0;
    }, 5_000);
    expect(unreadSignals(s)).toEqual([
      expect.stringMatching(/^journal read failed 5 times in a row, the task waits: .*EBUSY/),
    ]);
    await wakes(6);
    expect(unreadSignals(s)).toHaveLength(1);
    // Чтение прошло — полоса кончилась; новая полоса сбоев снова называется строкой.
    jam.on = false;
    await s.until(() => {
      s.run.wake();
      return jam.reads > 0;
    }, 5_000);
    await pause(30);
    jamNow(s, false);
    await s.until(() => {
      s.run.wake();
      return unreadSignals(s).length > 1;
    }, 5_000);
    expect(unreadSignals(s)[1]).toMatch(/^journal read failed 5 times in a row,/);
    await ended(s);
  });

  it('F-30 the retry pause: 1 s after the first failed read, doubling; a corrupt journal waits a minute at once', async () => {
    const watch = watchRetryTimers();
    const busy = await calm();
    jamNow(busy, false);
    await busy.until(() => watch.delays.length >= 1, 3_000);
    for (let i = 0; i < 3; i++) {
      busy.run.wake();
      await pause(20);
    }
    expect(watch.delays.slice(0, 2)).toEqual([1_000, 2_000]);
    await ended(busy);

    const again = watchRetryTimers();
    const bad = await calm();
    jamNow(bad, true);
    await bad.until(() => again.delays.length >= 1, 3_000);
    expect(again.delays[0]).toBe(60_000);
    await ended(bad);
  });

  it('F-61 a stop that lands while the failed read is being handled sets no retry timer', async () => {
    const watch = watchRetryTimers();
    let stopping: Promise<void> | undefined;
    const holder: { stand?: Stand } = {};
    const s = await calm((n) => {
      if (n.event === 'after-publish.read-failed' && holder.stand) {
        stopping = holder.stand.run.stop();
      }
    });
    holder.stand = s;
    jamNow(s, false);
    await s.until(() => stopping !== undefined, 3_000);
    await stopping;
    await pause(50);
    expect(watch.delays).toEqual([]);
    s.task.close();
    jam.on = false;
    jam.published = false;
    vi.restoreAllMocks();
  });

  it('F-30 a journal that cannot take its own unread line: noted with the bare cause cut to the limit, the loop lives', async () => {
    const notes: Note[] = [];
    const s = await calm((n) => notes.push(n));
    const task = s.task as unknown as {
      append: (line: { kind: string; data?: unknown }) => unknown;
    };
    const real = task.append.bind(s.task);
    const long = `disk full ${'q'.repeat(600)}`;
    task.append = (line) => {
      const data = line.data as { signal?: string } | undefined;
      if (line.kind === 'signal' && data?.signal === AFTER_PUBLISH_UNREAD_SIGNAL)
        throw new Error(long);
      return real(line);
    };
    jamNow(s, true);
    await s.until(() => notes.some((n) => n.event === 'after-publish.signal-failed'), 3_000);
    expect(notes.find((n) => n.event === 'after-publish.signal-failed')?.data.reason).toBe(
      long.slice(0, 300),
    );
    expect(notes.filter((n) => n.event === 'loop.failed')).toEqual([]);
    await ended(s);
  });
});

/** Детали строк `after-publish-unread` в журнале задачи. */
function unreadSignals(s: Stand): string[] {
  return readJournalLines(s.task.dir, s.task.taskId)
    .lines.filter(
      (l) =>
        l.kind === 'signal' &&
        (l.data as { signal: string }).signal === AFTER_PUBLISH_UNREAD_SIGNAL,
    )
    .map((l) => (l.data as { detail: string }).detail);
}
