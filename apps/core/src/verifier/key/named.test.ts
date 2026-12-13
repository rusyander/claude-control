import type { CheckRecord } from '@agentdeck/contracts/core/records';
import { describe, expect, it } from 'vitest';
import {
  freshRecords,
  freshRecordsAsync,
  NAMED_CAP,
  namedByRed,
  namedPaths,
  namedPathsAsync,
  pathTokens,
  SLICE_MS,
  type FreshDeps,
} from './named.ts';

/** Пути, названные выводом красного (ts-l-03 D7 b): внутри копии, через `/`, от её корня. */

/**
 * Сколько ходов сделал цикл событий, пока идёт `work`. Счёт, а не настенные часы: на загруженном
 * хосте промежутки растут при любом коде, а число ходов у разбора, что не уступает цикл, — не
 * больше одного, как бы ни шли часы.
 */
async function loopTurns<T>(work: () => Promise<T>): Promise<{ value: T; turns: number }> {
  let turns = 0;
  let on = true;
  const tick = (): void => {
    turns += 1;
    if (on) setImmediate(tick);
  };
  setImmediate(tick);
  const value = await work();
  on = false;
  return { value, turns };
}

// Прежняя регулярка целиком (раунд 1): новый разбор обязан давать ровно её совпадения.
const OLD_PATH =
  /(?<![\w.@+~-])(?:[A-Za-z]:[\\/]|[\\/])?[\w.@+~-]{1,255}(?:[\\/][\w.@+~-]{1,255}){0,63}\.[A-Za-z0-9]{1,8}\b/g;

describe('verifier/key path tokens (F-68 round 2)', () => {
  it('give exactly the matches of the former whole-log regex on fuzzed logs and on far-dot chains', () => {
    const parts = [
      'a',
      'b1',
      '/',
      '\\',
      ':',
      '.',
      '.ts',
      '.js',
      ' ',
      '\n',
      '-',
      '~',
      '@',
      'C:\\',
      '1',
      '_',
      '(',
      'x'.repeat(300),
      'й',
    ];
    // Линейный конгруэнтный генератор по модулю 2^32 в целых (`imul`): умножение в числах с
    // плавающей точкой выходило за 2^53 и замораживало младшие биты. Берутся старшие биты.
    let seed = 7;
    const rnd = (n: number): number => {
      seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
      return (seed >>> 8) % n;
    };
    const logs: string[] = [];
    for (let i = 0; i < 400; i += 1)
      logs.push(Array.from({ length: 1 + rnd(400) }, () => parts[rnd(parts.length)]).join(''));
    // Точка дальше `MAX_SPAN` от начала: дальние начала не проверяются, ответ тот же.
    logs.push(`${'a/'.repeat(9000)}b.ts`, `${'a/'.repeat(9000)}.x ${'q/'.repeat(70)}z.md`);
    logs.push(`${'ab/'.repeat(100)}${'c'.repeat(256)}.ts`, `p:${'/s'.repeat(64)}.ts`);
    for (const log of logs) {
      const got = [...pathTokens(log)].filter((t) => t !== null);
      expect(got).toEqual([...log.matchAll(OLD_PATH)].map((m) => m[0]));
    }
  });

  it('a large log is parsed asynchronously: the loop takes several turns during the parse, the answer equals the sync one', async () => {
    const bytes = Uint8Array.from({ length: 1_500_000 }, (_, i) => (i * 7919) % 256);
    // Часы среза подставлены: каждое чтение — +1 мс. Настоящий разбор такого вывода на быстром хосте
    // идёт ~30 мс, это три-четыре среза, и счёт ходов зависел от скорости машины (2 под покрытием).
    // Подставлены только часы разбора, не общие `performance.now` — ими меряет и сам vitest (F-66 r3).
    let clock = 0;
    const tickClock = (): number => (clock += 1);
    const base64 = Buffer.from(bytes).toString('base64');
    const log = [
      base64,
      base64,
      base64,
      base64,
      'took 1.5s '.repeat(20_000),
      `${'a/'.repeat(100_000)}x.ts`,
      'dist/gen.js:1:1 error',
    ].join('\n');
    const { value, turns } = await loopTurns(() =>
      namedPathsAsync(log, '/r', '', false, tickClock),
    );
    expect(value).toEqual(namedPaths(log, '/r', '', false));
    expect(value).toContain('dist/gen.js');
    // Порог выводится из самого разбора, а не задан числом (F-66 r3): мест уступки столько, сколько
    // `null` выдал `pathTokens`, и на каждые `SLICE_MS + 1` чтений часов — уступка, то есть ход цикла.
    // Смена `STEP` или `SLICE_MS` сдвигает порог вместе с кодом; разбор, что не уступает, даёт ≤ 1.
    const points = [...pathTokens(log)].filter((t) => t === null).length;
    expect(points).toBeGreaterThanOrEqual(10 * (SLICE_MS + 2));
    expect(turns).toBeGreaterThanOrEqual(Math.floor(points / (SLICE_MS + 2)));
  }, 120_000);
});

describe('verifier/key namedPaths', () => {
  it('reads eslint absolute paths (win32, any root case), tsc `(l,c)`, oxlint `[path:l:c]`, relative to the check cwd', () => {
    const log = [
      'c:\\Work\\Copy\\.agent\\tmp\\core-archive-mutants.mjs',
      'C:\\work\\copy\\RUSYAN~1\\gen.js',
      '  4:1  error  no-undef',
      'src/a.ts(3,4): error TS2339',
      '  ,-[lib/b.ts:1:2]',
      'D:\\elsewhere\\x.ts',
      // От cwd `apps/web` два уровня вверх — корень копии; три — уже вне её.
      '..\\..\\root.ts',
      '..\\..\\..\\outside.ts',
      'took 1.5s, 2.0ms',
    ].join('\n');
    expect(namedPaths(log, 'C:\\work\\copy', 'apps/web', true)).toEqual([
      '.agent/tmp/core-archive-mutants.mjs',
      'RUSYAN~1/gen.js',
      'apps/web/lib/b.ts',
      'apps/web/src/a.ts',
      'root.ts',
    ]);
  });

  it('reads POSIX absolute paths under the copy and drops those outside', () => {
    const log = '/repo/copy/dist/gen.js:1:1 error\n/repo/other/x.js\n';
    expect(namedPaths(log, '/repo/copy', '', false)).toEqual(['dist/gen.js']);
  });

  it('F-66: a name that merely starts with two dots is a path inside the copy; a real `..` exit is not', () => {
    expect(namedPaths('..x/a.ts:1:1', '/r', '', false)).toEqual(['..x/a.ts']);
    expect(namedPaths('..x\\a.ts:1:1', 'C:\\r', '', true)).toEqual(['..x/a.ts']);
    expect(namedPaths('../out.ts:1:1', '/r', '', false)).toEqual([]);
    expect(namedPaths('..\\out.ts:1:1', 'C:\\r', '', true)).toEqual([]);
  });

  it('F-67: a root with a letter whose lower case is longer (İ) keeps its offsets on win32', () => {
    expect(namedPaths('src\\a.ts:1:1', 'C:\\İstanbul', '', true)).toEqual(['src/a.ts']);
    expect(namedPaths('C:\\work\\a.ts:1:1', 'C:\\İstanbul', '', true)).toEqual([]);
  });

  it(`stops at ${NAMED_CAP} paths`, () => {
    const log = Array.from({ length: NAMED_CAP + 10 }, (_, i) => `f${i}.ts`).join('\n');
    expect(namedPaths(log, '/r', '', false)).toHaveLength(NAMED_CAP);
  });

  it('F-11: a long token with no extension (base64, `a/a/a/…`) is read in linear time, not quadratic', () => {
    // Безграничная регулярка: 'a/' × 20 000 — 13 с, 'a' × 40 000 — 2,8 с; ограниченная — десятки мс.
    for (const token of [
      'a/'.repeat(20_000),
      'a'.repeat(40_000),
      'A'.repeat(40_000) + '=='.repeat(10),
    ]) {
      const started = performance.now();
      expect(namedPaths(token, '/r', '', false)).toEqual([]);
      expect(performance.now() - started).toBeLessThan(1500);
    }
    const started = performance.now();
    expect(namedPaths('a/'.repeat(1_000_000), '/r', '', false)).toEqual([]);
    expect(performance.now() - started).toBeLessThan(10_000);
  });

  it('F-68: a 2 MB log with no path — one long token or base64 — is read in milliseconds or seconds, not minutes', () => {
    // Без левой границы каждое место внутри токена было началом попытки: 2 МБ base64 — 104 с,
    // 2 МБ одного токена — 2,7 с на цикле ядра.
    const token = 'x'.repeat(2 * 1024 * 1024);
    let started = performance.now();
    expect(namedPaths(token, '/r', '', false)).toEqual([]);
    expect(performance.now() - started).toBeLessThan(1500);
    const bytes = Uint8Array.from({ length: 1_500_000 }, (_, i) => (i * 7919) % 256);
    const base64 = Buffer.from(bytes).toString('base64');
    started = performance.now();
    expect(namedPaths(base64, '/r', '', false)).toEqual([]);
    expect(performance.now() - started).toBeLessThan(20_000);
  }, 300_000);

  it('F-11: the bounded pattern reads the same paths as before — Windows, POSIX, file:/// and a path after a long token', () => {
    const win = [
      'C:\\work\\x\\src\\a.ts:1:2',
      'src\\c.tsx(3,4)',
      'C:\\Users\\RUSYAN~1\\AppData\\Local\\Temp\\e.json',
      'b:\\foo.ts',
    ].join('\n');
    expect(namedPaths(win, 'C:\\work\\x', '', true).sort()).toEqual(
      ['src/a.ts', 'src/c.tsx'].sort(),
    );
    const posix = ['/r/src/b.ts:1:1', 'pkg/d.test.mjs', 'file:///r/f.mjs:1:1', 'g.json'].join('\n');
    expect(namedPaths(posix, '/r', '', false)).toEqual([
      'f.mjs',
      'g.json',
      'pkg/d.test.mjs',
      'src/b.ts',
    ]);
    // Длинный токен без точки не съедает путь, что идёт за ним на той же строке.
    expect(namedPaths(`${'x'.repeat(3000)} src/ok.ts:1:1`, '/r', '', false)).toEqual(['src/ok.ts']);
  });
});

/** Запись ключа с тем, что читает свежесть: id, вердикт, начало и длительность прогона. */
function rec(id: string, kind: 'pass' | 'fail', startedAt: number, ms = 10): CheckRecord {
  return { id, verdict: { kind }, startedAt, ms } as unknown as CheckRecord;
}

describe('verifier/key freshRecords (ts-l-03 D7 b)', () => {
  const logs: Record<string, string> = {
    red1: 'dist/gen.js:1:1 error\nsrc/a.ts:2:2 error\n',
    red2: 'src/a.ts:2:2 error\n',
  };
  const deps = (mtimes: Record<string, number | null>, ignored?: string[]): FreshDeps => ({
    log: (id) => (id in logs ? { value: logs[id] as string } : { unknown: 'log unread' }),
    ignored: (paths) =>
      ignored ? { value: paths.filter((p) => ignored.includes(p)) } : { unknown: 'git down' },
    modifiedAt: (rel) => mtimes[rel] ?? null,
  });
  const recs = [rec('pass0', 'pass', 0), rec('red1', 'fail', 100), rec('pass1', 'pass', 200)];

  it('keeps every record while the hidden file the last red named is older than each run end', () => {
    expect(freshRecords(recs, '/r', deps({ 'dist/gen.js': 5 }, ['dist/gen.js']))).toEqual(recs);
  });

  it('drops red and green runs that ended before the hidden file changed; later runs stay', () => {
    const got = freshRecords(recs, '/r', deps({ 'dist/gen.js': 150 }, ['dist/gen.js']));
    expect(got.map((r) => r.id)).toEqual(['pass1']);
  });

  it('a tracked named file is no edge: the key already sees it', () => {
    const mtimes = { 'dist/gen.js': 5, 'src/a.ts': 10_000 };
    expect(freshRecords(recs, '/r', deps(mtimes, ['dist/gen.js']))).toEqual(recs);
    const only = [rec('red2', 'fail', 100)];
    expect(freshRecords(only, '/r', deps({ 'src/a.ts': 10_000 }, ['dist/gen.js']))).toEqual(only);
  });

  it('no red, an unread log or an unknown change time decide safely', () => {
    const green = [rec('pass0', 'pass', 0)];
    expect(freshRecords(green, '/r', deps({}, []))).toEqual(green);
    const lost = [rec('gone', 'fail', 0)];
    expect(freshRecords(lost, '/r', deps({}, []))).toEqual(lost);
    // git не ответил — названное считается спрятанным; время не узнано — граница бесконечна.
    expect(freshRecords(recs, '/r', deps({ 'src/a.ts': 0 }))).toEqual([]);
  });

  it('F-68: freshRecordsAsync waits for git as a promise and draws the same edge', async () => {
    const d = deps({ 'dist/gen.js': 150 }, ['dist/gen.js']);
    const async = {
      ...d,
      ignored: (paths: readonly string[]) => Promise.resolve(d.ignored(paths)),
    };
    expect((await freshRecordsAsync(recs, '/r', async)).map((r) => r.id)).toEqual(['pass1']);
    const failed = { ...d, ignored: () => Promise.resolve({ unknown: 'git down' }) };
    expect(await freshRecordsAsync(recs, '/r', failed)).toEqual([]);
  });

  it('F-68: the red log is read and parsed once per log content and copy root; an unread log is tried again', () => {
    const red = {
      ...rec('redm', 'fail', 100),
      log: { sha: 'sha-memo-1' },
    } as unknown as CheckRecord;
    let reads = 0;
    const log = (): { value: string } => {
      reads += 1;
      return { value: 'dist/gen.js:1:1 error\n' };
    };
    expect(namedByRed([red], '/memo', log)).toEqual(['dist/gen.js']);
    expect(namedByRed([red], '/memo', log)).toEqual(['dist/gen.js']);
    expect(reads).toBe(1);
    // Другой корень копии — свой разбор: относительные и абсолютные пути читаются от него.
    expect(namedByRed([red], '/other', log)).toEqual(['dist/gen.js']);
    expect(reads).toBe(2);
    const lost = { ...red, log: { sha: 'sha-memo-2' } } as unknown as CheckRecord;
    let tries = 0;
    const flaky = (): { value: string } | { unknown: string } =>
      ++tries === 1 ? { unknown: 'busy' } : { value: 'dist/gen.js\n' };
    expect(namedByRed([lost], '/memo', flaky)).toBeNull();
    expect(namedByRed([lost], '/memo', flaky)).toEqual(['dist/gen.js']);
  });
});
