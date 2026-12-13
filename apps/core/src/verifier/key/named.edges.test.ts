import { mkdtempSync, rmSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CheckRecord } from '@agentdeck/contracts/core/records';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { modifiedAtSync } from '../../platform/git/ignored.ts';
import {
  freshRecords,
  freshRecordsAsync,
  NAMED_CAP,
  namedByRed,
  namedByRedAsync,
  namedPaths,
  namedPathsAsync,
  pathTokens,
  type FreshDeps,
} from './named.ts';

/**
 * Края разбора имён из вывода красного, которых не держали соседние проверки: правила POSIX для
 * обратной косой и корня копии, предел путей и уступки асинхронного разбора, граница свежести,
 * память разбора и выбор последнего красного. Мутанты `mustfail` (23.11.2026) каждый из этих краёв
 * оставляли зелёным.
 *
 * @covers verifier/key/named.ts
 */

afterEach(() => vi.restoreAllMocks());

const recOf = (id: string, startedAt: number, sha?: string, ms = 10): CheckRecord =>
  ({
    id,
    verdict: { kind: 'fail' },
    startedAt,
    ms,
    ...(sha ? { log: { sha } } : {}),
  }) as unknown as CheckRecord;

const nullsOf = (log: string): number => [...pathTokens(log)].filter((t) => t === null).length;

describe('namedPaths: what is not a path inside the copy', () => {
  it('POSIX: a backslash is no separator, so Windows-style names are not paths of the copy', () => {
    expect(namedPaths('at C:\\work\\a.ts and src\\b.ts', '/r', '', false)).toEqual([]);
    expect(namedPaths('at src/ok.ts and src\\b.ts', '/r', '', false)).toEqual(['src/ok.ts']);
  });

  it('the copy root itself is not a path of the copy', () => {
    expect(namedPaths('see /tmp/copy.d', '/tmp/copy.d', '', false)).toEqual([]);
  });

  it('the parent of the copy root (rel is exactly `..`) is outside, a file inside stays', () => {
    expect(namedPaths('see /tmp/proj.d here', '/tmp/proj.d/sub', '', false)).toEqual([]);
    expect(namedPaths('see /tmp/proj.d here and a.ts', '/tmp/proj.d/sub', '', false)).toEqual([
      'a.ts',
    ]);
  });
});

describe('namedPaths / namedPathsAsync: the cap and the host rules', () => {
  const many = Array.from({ length: NAMED_CAP * 2 }, (_, i) => `src/f${i}.ts`).join('\n');

  it('the synchronous parse stops at the cap', () => {
    expect(namedPaths(many, '/r', '', false)).toHaveLength(NAMED_CAP);
  });

  it('the asynchronous parse stops at the cap as well', async () => {
    expect(await namedPathsAsync(many, '/r', '', false)).toHaveLength(NAMED_CAP);
  });

  it('with no platform given the async parse reads the log by the rules of the host OS', async () => {
    const win = process.platform === 'win32';
    const top = win ? 'C:\\copy-edges' : '/copy-edges';
    const sep = win ? '\\' : '/';
    expect(await namedPathsAsync(`${top}${sep}a${sep}b.ts:1:1`, top, '')).toEqual(['a/b.ts']);
  });
});

describe('namedPathsAsync: yielding the loop of the core', () => {
  // Каждый отрезок `a` — один шаг счёта уступок, на 256 шагов приходится один `null` генератора.
  const log = 'a '.repeat(256 * 40);

  async function yieldsWith(now: () => number): Promise<number> {
    const spy = vi.spyOn(globalThis, 'setImmediate');
    await namedPathsAsync(log, '/r', '', false, now);
    const calls = spy.mock.calls.length;
    spy.mockRestore();
    return calls;
  }

  it('a clock that never moves never yields', async () => {
    expect(await yieldsWith(() => 0)).toBe(0);
  });

  it('a moving clock yields, and the slice restarts after a yield — not at every step', async () => {
    let t = 0;
    const yields = await yieldsWith(() => (t += 1));
    expect(yields).toBeGreaterThan(0);
    // 40 мест уступки, срок среза 8 «мс»: без сброса среза уступало бы каждое место после первого.
    expect(yields).toBeLessThan(10);
  });
});

describe('pathTokens: work stays linear on logs that hold few paths', () => {
  it('after the last dot of a segment the scan does not re-try every later separator', () => {
    const log = `a.ts/${'x/'.repeat(50_000)}`;
    expect([...pathTokens(log)].filter((t) => t !== null)).toEqual(['a.ts']);
    // Работа шагами: 3 шага разбора, а не по шагу на каждый из 50 тыс. разделителей.
    expect(nullsOf(log)).toBe(0);
  });

  it('a long word run with a dot far ahead is skipped as a whole, not start by start', () => {
    const log = `${'x'.repeat(10_000)}.ts`;
    expect([...pathTokens(log)].filter((t) => t !== null)).toEqual([]);
    expect(nullsOf(log)).toBe(0);
  });
});

describe('freshRecords: the edge is inclusive', () => {
  const red = recOf('r', 100);
  const deps = (mtime: number): FreshDeps => ({
    log: () => ({ value: 'dist/gen.js:1:1 error\n' }),
    ignored: (paths) => ({ value: [...paths] }),
    modifiedAt: () => mtime,
  });

  it('a run that ended exactly when the hidden file changed is kept, one ms earlier is dropped', () => {
    expect(freshRecords([red], '/r', deps(110))).toEqual([red]);
    expect(freshRecords([red], '/r', deps(111))).toEqual([]);
  });
});

describe('freshness ignores names that are not files of this copy (rr-l-01 key 9ac1390b)', () => {
  it('a retry log naming the test-title word run.local does not drop the older unit record', () => {
    const dir = mkdtempSync(join(tmpdir(), 'core-fresh-root-'));
    try {
      const t0 = Date.now() - 3_600_000;
      // Красный единицы (.0) кончился в T0, красный повтора (.2) — позже; оба раньше правки корня копии.
      const unit = recOf('key.0', t0, 'sha-unit');
      const retry = recOf('key.2', t0 + 5_000, 'sha-retry');
      // Корень копии тронули после записей: любая правка записи корня двигает его mtime.
      utimesSync(dir, new Date(t0 + 600_000), new Date(t0 + 600_000));
      const logs: Record<string, string> = {
        'key.0': 'FAIL src/a.test.ts\n',
        'key.2': '#11 from the P11 arm: run.local slots/feed catalog drift\n',
      };
      const got = freshRecords([unit, retry], dir, {
        log: (id) => ({ value: logs[id] ?? '' }),
        // `.gitignore: *.local` прячет слово из названия теста, хотя пути с таким именем в копии нет.
        ignored: () => ({ value: ['run.local'] }),
        modifiedAt: (rel) => modifiedAtSync(dir, rel),
      });
      expect(got.map((r) => r.id)).toEqual(['key.0', 'key.2']);
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  });

  it('an absent name stays skipped while a named file that exists still moves the edge', () => {
    const red = recOf('r', 100);
    const mk = (modifiedAt: FreshDeps['modifiedAt']): FreshDeps => ({
      log: () => ({ value: 'dist/gen.js:1:1 error\n' }),
      ignored: (paths) => ({ value: [...paths] }),
      modifiedAt,
    });
    expect(
      freshRecords(
        [red],
        '/r',
        mk(() => undefined),
      ),
    ).toEqual([red]);
    expect(
      freshRecords(
        [red],
        '/r',
        mk(() => 111),
      ),
    ).toEqual([]);
    // Не прочитанное по-прежнему даёт бесконечную границу: запись старше правки не доживает.
    expect(
      freshRecords(
        [red],
        '/r',
        mk(() => null),
      ),
    ).toEqual([]);
  });
});

describe('freshness: a named ignored file that existed at the run and is gone now (rr-l-01 residual)', () => {
  const T0 = Date.now() - 3_600_000;
  const withDir = (body: (dir: string) => void): void => {
    const dir = mkdtempSync(join(tmpdir(), 'core-fresh-gone-'));
    try {
      body(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  };
  const depsOf = (dir: string, name: string): FreshDeps => ({
    log: () => ({ value: `ENOENT: no such file ${name}\n` }),
    // `.gitignore: *.local` прячет имя; существует оно или нет, решает диск копии.
    ignored: () => ({ value: [name] }),
    modifiedAt: (rel) => modifiedAtSync(dir, rel),
  });
  const redOf = (extra: Partial<CheckRecord> = {}): CheckRecord => ({
    ...recOf('r', T0, `gone-${Math.random()}`),
    ...extra,
  });

  it('a top-level name the run saw and the user deleted drops the record made before the deletion', () => {
    withDir((dir) => {
      // Файла нет ни одного сегмента ниже корня; корень тронут удалением уже после прогона.
      utimesSync(dir, new Date(T0 + 600_000), new Date(T0 + 600_000));
      const seen = redOf({ namedPresent: ['.env.local'] });
      expect(freshRecords([seen], dir, depsOf(dir, '.env.local'))).toEqual([]);
    });
  });

  it('a record made after the deletion stays: the root time is a bound, not an endless one', () => {
    withDir((dir) => {
      utimesSync(dir, new Date(T0 + 600_000), new Date(T0 + 600_000));
      const seen = redOf({ namedPresent: ['.env.local'] });
      const green = { ...recOf('g', T0 + 900_000), verdict: { kind: 'pass' } } as CheckRecord;
      expect(freshRecords([seen, green], dir, depsOf(dir, '.env.local'))).toEqual([green]);
    });
  });

  it('a name that never existed here (run.local) leaves the record fresh whatever the root time', () => {
    withDir((dir) => {
      utimesSync(dir, new Date(T0 + 600_000), new Date(T0 + 600_000));
      // Красный без поля: то, что названо, в копии не лежало.
      const seen = redOf({ namedPresent: ['src/other.ts'] });
      expect(freshRecords([seen], dir, depsOf(dir, 'run.local'))).toEqual([seen]);
    });
  });

  it('an old record without the field behaves as before: an absent name gives no edge', () => {
    withDir((dir) => {
      utimesSync(dir, new Date(T0 + 600_000), new Date(T0 + 600_000));
      const old = redOf();
      expect(old).not.toHaveProperty('namedPresent');
      expect(freshRecords([old], dir, depsOf(dir, '.env.local'))).toEqual([old]);
    });
  });

  it('async parse gives the same answer', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'core-fresh-gone-a-'));
    try {
      utimesSync(dir, new Date(T0 + 600_000), new Date(T0 + 600_000));
      const seen = redOf({ namedPresent: ['.env.local'] });
      const d = depsOf(dir, '.env.local');
      const got = await freshRecordsAsync([seen], dir, {
        log: d.log,
        ignored: async (p) => d.ignored(p),
        modifiedAt: d.modifiedAt,
      });
      expect(got).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  });
});

describe('namedByRed / namedByRedAsync: the last red, the memory, the empty answer', () => {
  const logsOf = (by: Record<string, string>) => {
    const reads: string[] = [];
    const log = (id: string): { value: string } | { unknown: string } => {
      reads.push(id);
      return id in by ? { value: by[id] as string } : { unknown: 'unread' };
    };
    return { log, reads };
  };

  it('the later red wins whatever the record order, and on a tie the later in the list', () => {
    const { log } = logsOf({ old: 'src/old.ts', new: 'src/new.ts', tie: 'src/tie.ts' });
    const old = recOf('old', 100, 'ord-old');
    const fresh = recOf('new', 200, 'ord-new');
    const tie = recOf('tie', 200, 'ord-tie');
    expect(namedByRed([old, fresh], '/ord', log)).toEqual(['src/new.ts']);
    expect(namedByRed([fresh, old], '/ord', log)).toEqual(['src/new.ts']);
    expect(namedByRed([fresh, tie], '/ord', log)).toEqual(['src/tie.ts']);
  });

  it('a log that names no path answers null, in both parses', async () => {
    const { log } = logsOf({ none: 'nothing here\n' });
    const none = recOf('none', 1, 'none-sha');
    expect(namedByRed([none], '/none', log)).toBeNull();
    expect(await namedByRedAsync([none], '/none', log)).toBeNull();
  });

  it('async: an unread log answers null and is tried again; a read one is parsed once', async () => {
    let tries = 0;
    const log = (): { value: string } | { unknown: string } =>
      ++tries === 1 ? { unknown: 'busy' } : { value: 'dist/gen.js\n' };
    const red = recOf('aw', 1, 'async-sha');
    expect(await namedByRedAsync([red], '/async', log)).toBeNull();
    expect(await namedByRedAsync([red], '/async', log)).toEqual(['dist/gen.js']);
    expect(await namedByRedAsync([red], '/async', log)).toEqual(['dist/gen.js']);
    expect(tries).toBe(2);
  });

  it('the memory holds recent logs only: the oldest is read again, the newest is not', () => {
    const { log, reads } = logsOf({ evict: 'src/e.ts' });
    const red = (i: number): CheckRecord => recOf('evict', 1, `evict-${i}`);
    for (let i = 0; i < 300; i++) namedByRed([red(i)], '/evict', log);
    expect(reads).toHaveLength(300);
    namedByRed([red(299)], '/evict', log);
    expect(reads).toHaveLength(300);
    namedByRed([red(0)], '/evict', log);
    expect(reads).toHaveLength(301);
  });
});
