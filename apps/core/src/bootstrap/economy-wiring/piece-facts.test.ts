import { describe, expect, it } from 'vitest';
import type { Fact } from '@agentdeck/contracts/core/facts';
import type { CheckEntry, CheckRegistry } from '@agentdeck/contracts/core/records';
import { readFact } from '../../lib/facts/read-fact.ts';
import { checkRegistryCache, pieceCoverageOf } from './piece-facts.ts';

/**
 * Факты куска для суда `delegate`: покрытие своих путей проверкой договора (F-41, F-42) и кэш
 * реестров (F-214, F-215, F-216).
 */

const entry = (over: Partial<CheckEntry>): CheckEntry => ({
  id: 'c',
  class: 'test-runner',
  argv: ['x'],
  cwd: 'src',
  unit: 'project',
  requiredAt: [],
  baseDependent: false,
  inputs: [],
  envAllow: [],
  tools: [],
  artifacts: [],
  needs: [],
  source: 'detected',
  ...over,
});

const registryOf = (checks: CheckEntry[]): Fact<CheckRegistry> => ({
  value: { units: {}, machinery: [], checks, rejected: [] },
});

const coverOf = (cwd: string, owned: string[]) =>
  pieceCoverageOf({
    registry: registryOf([entry({ cwd })]),
    repoKey: 'r',
    check: 'c',
    ownedPaths: owned,
  });

describe('stage 18 F-41: a mask inside a file name does not make the literal head a directory', () => {
  it('src/foo*.ts is not covered by a check that runs in src/foo', () => {
    expect(coverOf('src/foo', ['src/foo*.ts']).covered).toBe(false);
    expect(coverOf('src/foo', ['src/foobar.ts']).covered).toBe(false);
  });

  it('src/foo/** stays covered by src/foo, src/** by src', () => {
    expect(coverOf('src/foo', ['src/foo/**']).covered).toBe(true);
    expect(coverOf('src', ['src/**']).covered).toBe(true);
    expect(coverOf('src', ['src/foo*.ts']).covered).toBe(true);
  });
});

describe('stage 18 F-42: .. segments are resolved before the coverage is judged', () => {
  it('src/../lib/foo.ts is judged as lib/foo.ts, outside the check of src', () => {
    expect(coverOf('src', ['lib/foo.ts']).covered).toBe(false);
    expect(coverOf('src', ['src/../lib/foo.ts']).covered).toBe(false);
  });

  it('a path leaving the repository is unknown, with the reason', () => {
    const got = coverOf('src', ['../x.ts']);
    expect(got.covered).toBeNull();
    expect(got.why).toMatch(/escapes the repository/);
  });

  it('src/a/../b.ts is the file src/b.ts: covered by src', () => {
    expect(coverOf('src', ['src/a/../b.ts']).covered).toBe(true);
  });
});

describe('stage 18 F-214 / F-215 / F-216: the registry cache', () => {
  const good = registryOf([entry({})]);
  const flush = () => new Promise((r) => setTimeout(r, 0));

  it('F-216: a failed refresh keeps the good registry of the earlier read', async () => {
    let clock = 0;
    let calls = 0;
    const port = checkRegistryCache(
      () => async () => {
        calls += 1;
        if (calls > 1) throw new Error('git busy');
        return good;
      },
      { now: () => clock, refreshMs: 10 },
    );
    const repo = { repoKey: 'r', path: '/p' };
    expect(port(repo)).toEqual({ unknown: 'not read yet' });
    await flush();
    expect(port(repo)).toBe(good);
    clock = 100;
    port(repo);
    await flush();
    expect(calls).toBe(2);
    expect(port(repo)).toBe(good);
  });

  it('F-215: a reader that throws synchronously does not freeze the repository', async () => {
    let clock = 0;
    let calls = 0;
    const port = checkRegistryCache(
      () =>
        (() => {
          calls += 1;
          if (calls === 1) throw new Error('sync boom');
          return Promise.resolve(good);
        }) as never,
      { now: () => clock, refreshMs: 10 },
    );
    const repo = { repoKey: 'r', path: '/p' };
    port(repo);
    await flush();
    expect(port(repo)).toMatchObject({ unknown: expect.stringContaining('sync boom') });
    clock = 100;
    port(repo);
    await flush();
    expect(port(repo)).toBe(good);
  });

  it('F-214: the cache keeps a bounded number of repositories', async () => {
    const reads: string[] = [];
    const port = checkRegistryCache(() => async (r) => {
      reads.push(r.path);
      return good;
    });
    for (let i = 0; i < 100; i++) port({ repoKey: 'r', path: `/p${i}` });
    await flush();
    reads.length = 0;
    // /p0 вытеснен: его чтение идёт заново (ячейка новая, факт «не прочитан»).
    expect(port({ repoKey: 'r', path: '/p0' })).toEqual({ unknown: 'not read yet' });
    await flush();
    expect(reads).toEqual(['/p0']);
  });

  // F-241: граница предела (64) и порядок по давности обращения, а не по порядку первого чтения.
  describe('F-241: the bound is 64 cells, the longest-untouched one leaves first', () => {
    const open = () => {
      const port = checkRegistryCache(() => async () => good, { refreshMs: 1e9 });
      const at = (i: number) => ({ repoKey: 'r', path: `/p${i}` });
      return { port, at };
    };

    it('exactly 64 repositories all stay; the 65th pushes out only the oldest', async () => {
      const { port, at } = open();
      for (let i = 0; i < 64; i++) port(at(i));
      await flush();
      for (let i = 0; i < 64; i++) expect(port(at(i))).toBe(good);
      port(at(64));
      await flush();
      // /p0 вытеснен (при проверке он же и встанет заново, поэтому смотрим его последним).
      for (let i = 1; i <= 64; i++) expect(port(at(i))).toBe(good);
      expect(port(at(0))).toEqual({ unknown: 'not read yet' });
    });

    it('a repository touched again survives the push, the next oldest leaves instead', async () => {
      const { port, at } = open();
      for (let i = 0; i < 64; i++) port(at(i));
      await flush();
      port(at(0));
      port(at(64));
      await flush();
      expect(port(at(0))).toBe(good);
      expect(port(at(64))).toBe(good);
      expect(port(at(2))).toBe(good);
      expect(port(at(1))).toEqual({ unknown: 'not read yet' });
    });
  });

  it('F-242: evicting a repository mid-read neither starts a second read nor loses the answer', async () => {
    const started: string[] = [];
    let release: (fact: Fact<CheckRegistry>) => void = () => {};
    const port = checkRegistryCache(
      () => (r) => {
        started.push(r.path);
        return r.path === '/slow'
          ? new Promise<Fact<CheckRegistry>>((resolve) => (release = resolve))
          : Promise.resolve(good);
      },
      { refreshMs: 1e9 },
    );
    const slow = { repoKey: 'r', path: '/slow' };
    port(slow);
    for (let i = 0; i < 70; i++) port({ repoKey: 'r', path: `/p${i}` });
    // Ячейка медленного вытеснена, чтение идёт: то же обращение не запускает второе.
    port(slow);
    expect(started.filter((p) => p === '/slow')).toHaveLength(1);
    release(good);
    await flush();
    expect(port(slow)).toBe(good);
    expect(started.filter((p) => p === '/slow')).toHaveLength(1);
  });

  describe('F-62: the real reader never rejects, so a failure answered as unknown keeps the good registry', () => {
    const run = async (second: () => Promise<Fact<CheckRegistry>>) => {
      let clock = 0;
      let calls = 0;
      const port = checkRegistryCache(
        () => () => {
          calls += 1;
          return calls === 1 ? Promise.resolve(good) : second();
        },
        { now: () => clock, refreshMs: 10 },
      );
      const repo = { repoKey: 'r', path: '/p' };
      port(repo);
      await flush();
      expect(port(repo)).toBe(good);
      clock = 100;
      port(repo);
      await flush();
      expect(calls).toBe(2);
      return port(repo);
    };

    it('readFact turns a throwing reader into unknown: the good registry stays', async () => {
      const got = await run(() =>
        readFact<CheckRegistry>('check.registry', async () => {
          throw new Error('profile unreadable');
        }),
      );
      expect(got).toBe(good);
    });

    it('a read that timed out (unknown) does not replace it either', async () => {
      expect(await run(async () => ({ unknown: 'timeout after 5000 ms' }))).toBe(good);
    });

    it('a registry that is gone (absent) does replace it', async () => {
      expect(await run(async () => ({ absent: true }))).toEqual({ absent: true });
    });

    it('a new good registry replaces the old one', async () => {
      const next = registryOf([entry({ id: 'other' })]);
      expect(await run(async () => next)).toBe(next);
    });

    it('a first read that fails stays unknown (nothing good to keep)', async () => {
      const port = checkRegistryCache(() => async () => ({ unknown: 'profile unreadable' }));
      const repo = { repoKey: 'r', path: '/p' };
      port(repo);
      await flush();
      expect(port(repo)).toEqual({ unknown: 'profile unreadable' });
    });
  });
});
