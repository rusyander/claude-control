import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import type { StepCtx } from '../../conductor/run/run.types.ts';
import type { LiveTask } from '../../journal/resume.ts';
import {
  byBehaviour,
  fakeRunner,
  repo,
  row,
} from '../../verifier/mutate/__fixtures__/plan-repo.ts';
import { findVitestEntry, vitestRunner, type AddedLine } from '../../verifier/mutate/index.ts';
import {
  delegatedMutateRung,
  l4Budget,
  L4_ROW_CAP,
  MAX_NEW_FILE_BYTES,
  L4_WAIT_LIMIT_MS,
  runPlanInTurn,
  WEAK_TEST_SIGNAL,
} from './delegation-mutate.ts';

/**
 * Ступень L4 делегата целиком (`delegatedMutateRung`): настоящий git копии, настоящий vitest ядра
 * (связь в `node_modules` пакета), настоящий `runPlan`. Подделана только живая задача — её база и
 * журнал сигналов. Монорепо из двух пакетов: у `pkgA` vitest свой, у `pkgB` его нет.
 */

const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

const CODE = 'export const add = (a, b) => a + b;\n';
const WEAK =
  "import { add } from './a.mjs';\nit('adds', () => { expect(typeof add(1, 2)).toBe('number'); });\n";

function monorepo(): { root: string; base: string } {
  const root = join(mkdtempSync(join(tmpdir(), 'l4-rung-')), 'proj');
  for (const pkg of ['pkgA', 'pkgB']) {
    mkdirSync(join(root, pkg, 'src'), { recursive: true });
    writeFileSync(join(root, pkg, 'package.json'), `{ "name": "${pkg}", "type": "module" }\n`);
  }
  writeFileSync(
    join(root, 'pkgA', 'vitest.config.mjs'),
    'export default { test: { globals: true } };\n',
  );
  writeFileSync(join(root, '.gitignore'), 'node_modules\n');
  const entry = findVitestEntry(dirname(fileURLToPath(import.meta.url)));
  if (!entry) throw new Error('rung test: vitest of the core not found');
  mkdirSync(join(root, 'pkgA', 'node_modules'), { recursive: true });
  symlinkSync(
    realpathSync(dirname(entry)),
    join(root, 'pkgA', 'node_modules', 'vitest'),
    'junction',
  );
  git(root, 'init', '-q', '-b', 'main');
  git(root, 'add', '-A');
  git(root, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'base');
  return { root, base: git(root, 'rev-parse', 'HEAD') };
}

function liveTask(
  base: string,
  ended: 'cancelled' | null = null,
): LiveTask & { append: ReturnType<typeof vi.fn> } {
  return {
    state: {
      units: { u: { repoKey: 'r', after: [] } },
      created: { repos: [{ repoKey: 'r', baseRef: base }] },
      ended,
    },
    append: vi.fn(),
  } as unknown as LiveTask & { append: ReturnType<typeof vi.fn> };
}

const step = (copyDir: string): StepCtx => ({ copyDir, unitId: 'u', stepId: 's' }) as StepCtx;

function write(root: string, files: Record<string, string>): void {
  for (const [path, body] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), body);
  }
}

describe('stage 18 P2 round 3: L4 rung over a two-package copy', () => {
  it('a package without vitest is named, the weak test of the package that ran is still refused', async () => {
    const { root, base } = monorepo();
    write(root, {
      'pkgA/src/a.mjs': CODE,
      'pkgA/src/a.test.mjs': WEAK,
      'pkgB/src/b.test.mjs': "it('b', () => {});\n",
    });
    const task = liveTask(base);
    const got = await delegatedMutateRung(task, step(root));
    expect(got.facts).toEqual({
      mutate: 'red',
      mutants: 1,
      killed: 0,
      survived: 1,
      notRun: [`vitest not found from ${join(root, 'pkgB')}`],
    });
    expect(got.refusal).toMatchObject({ ok: false, code: 'delegated-weak-test' });
    expect(
      task.append.mock.calls.map(([e]) => (e as { data: { signal: string } }).data.signal),
    ).toEqual([WEAK_TEST_SIGNAL]);
    expect(readFileSync(join(root, 'pkgA/src/a.mjs'), 'utf8')).toBe(CODE);
  }, 120_000);

  it('only the package without vitest: not run, named — never "no mutant applied"', async () => {
    const { root, base } = monorepo();
    write(root, { 'pkgB/src/b.mjs': CODE, 'pkgB/src/b.test.mjs': "it('b', () => {});\n" });
    const got = await delegatedMutateRung(liveTask(base), step(root));
    expect(got).toEqual({
      facts: { mutate: `not run: vitest not found from ${join(root, 'pkgB')}`, mutants: 1 },
    });
  });

  it('the code changed while the step was queued: no mutant applies — not run, never green; the wait is a fact', async () => {
    const { root, base } = monorepo();
    write(root, { 'pkgA/src/a.mjs': CODE, 'pkgA/src/a.test.mjs': WEAK });
    // Второй взгляд на часы — начало хода: файл к нему уже другой, `find` плана в нём не находится.
    let calls = 0;
    const now = (): number => {
      calls += 1;
      if (calls === 2)
        writeFileSync(join(root, 'pkgA/src/a.mjs'), 'export const add = (a, b) => b;\n');
      return calls === 1 ? 0 : 1500;
    };
    const got = await delegatedMutateRung(liveTask(base), step(root), { now });
    expect(got).toEqual({
      facts: { mutate: 'not run: no mutant applied', mutants: 1, queuedMs: 1500 },
    });
  }, 120_000);
});

describe('stage 18 review fixes: L4 judges each package by its own tests', () => {
  const STRONG =
    "import { sub } from './b.mjs';\nit('subs', () => { expect(sub(3, 1)).toBe(2); });\n";
  const STRONG_A =
    "import { add } from './a.mjs';\nit('adds', () => { expect(add(1, 2)).toBe(3); });\n";

  it('F-98: the code of a package whose vitest is missing is not judged by the tests of another package', async () => {
    const { root, base } = monorepo();
    write(root, {
      'pkgA/src/a.mjs': CODE,
      'pkgA/src/a.test.mjs': STRONG_A,
      'pkgB/src/b.mjs': 'export const sub = (a, b) => a - b;\n',
      'pkgB/src/b.test.mjs': STRONG,
    });
    const got = await delegatedMutateRung(liveTask(base), step(root));
    expect(got.refusal).toBeUndefined();
    expect(got.facts).toMatchObject({
      mutate: 'green',
      survived: 0,
      notRun: [`vitest not found from ${join(root, 'pkgB')}`],
    });
  }, 120_000);

  it('F-31: the refusal reason and the signal detail of a survivor carry no Russian', async () => {
    const { root, base } = monorepo();
    write(root, { 'pkgA/src/a.mjs': CODE, 'pkgA/src/a.test.mjs': WEAK });
    const task = liveTask(base);
    const got = await delegatedMutateRung(task, step(root));
    expect(got.refusal?.reason).toMatch(/survived: test green with the mutant/);
    expect(got.refusal?.reason).not.toMatch(/[Ѐ-ӿ]/);
    const detail = (task.append.mock.calls[0]?.[0] as { data: { detail: string } }).data.detail;
    expect(detail).not.toMatch(/[Ѐ-ӿ]/);
  }, 120_000);

  it('F-190: a base branch named like a tracked path does not make git fail', async () => {
    const { root } = monorepo();
    git(root, 'branch', 'pkgA');
    write(root, { 'pkgA/src/a.mjs': CODE, 'pkgA/src/a.test.mjs': STRONG_A });
    const got = await delegatedMutateRung(liveTask('pkgA'), step(root));
    expect(got.refusal).toBeUndefined();
    expect(got.facts).toMatchObject({ mutate: 'green' });
  }, 120_000);

  /** Тело файла ровно в `bytes` байт: `head`, затем комментарий-заполнитель (ASCII). */
  const padded = (head: string, bytes: number): string =>
    `${head}// ${'x'.repeat(bytes - head.length - 4)}\n`;

  it('F-191/F-47: a huge untracked file is not read into lines and is named, never read as "no tests"', async () => {
    const { root, base } = monorepo();
    write(root, { 'pkgA/src/huge.test.mjs': `${'it("x", () => {});\n'.repeat(80_000)}` });
    const got = await delegatedMutateRung(liveTask(base), step(root));
    expect(got.facts).toEqual({
      mutate: 'not run: new file over 1 MiB not read: pkgA/src/huge.test.mjs',
    });
    expect(got.refusal).toBeUndefined();
  });

  it('F-47: a weak test padded past 1 MiB is named as not run, not "no delegate vitest tests"; so is padded code', async () => {
    const { root, base } = monorepo();
    write(root, {
      'pkgA/src/a.mjs': CODE,
      'pkgA/src/a.test.mjs': padded(WEAK, MAX_NEW_FILE_BYTES + 1),
    });
    const weak = await delegatedMutateRung(liveTask(base), step(root));
    expect(weak.refusal).toBeUndefined();
    expect(weak.facts).toEqual({
      mutate: 'not run: new file over 1 MiB not read: pkgA/src/a.test.mjs',
    });
    const other = monorepo();
    write(other.root, {
      'pkgA/src/a.mjs': padded(CODE, MAX_NEW_FILE_BYTES + 1),
      'pkgA/src/a.test.mjs': WEAK,
    });
    const code = await delegatedMutateRung(liveTask(other.base), step(other.root));
    expect(code.facts).toEqual({
      mutate: 'not run: new file over 1 MiB not read: pkgA/src/a.mjs',
    });
  });

  it('F-209: exactly 1 MiB is read (the weak test is refused), one byte more is skipped and named', async () => {
    const { root, base } = monorepo();
    write(root, {
      'pkgA/src/a.mjs': CODE,
      'pkgA/src/a.test.mjs': padded(WEAK, MAX_NEW_FILE_BYTES),
    });
    const at = await delegatedMutateRung(liveTask(base), step(root));
    expect(at.facts).toMatchObject({ mutate: 'red', survived: 1 });
    expect(at.refusal).toMatchObject({ ok: false, code: 'delegated-weak-test' });
    const over = monorepo();
    write(over.root, {
      'pkgA/src/a.mjs': CODE,
      'pkgA/src/a.test.mjs': padded(WEAK, MAX_NEW_FILE_BYTES + 1),
    });
    const past = await delegatedMutateRung(liveTask(over.base), step(over.root));
    expect(past.refusal).toBeUndefined();
    expect(String(past.facts.mutate)).toMatch(
      /new file over 1 MiB not read: pkgA\/src\/a\.test\.mjs/,
    );
  }, 240_000);

  it('F-47: a skipped file next to a judged strong test makes the result partial, never green', async () => {
    const { root, base } = monorepo();
    write(root, {
      'pkgA/src/a.mjs': CODE,
      'pkgA/src/a.test.mjs': STRONG_A,
      'pkgA/src/big.test.mjs': padded("it('b', () => {});\n", MAX_NEW_FILE_BYTES + 1),
    });
    const got = await delegatedMutateRung(liveTask(base), step(root));
    expect(got.refusal).toBeUndefined();
    expect(got.facts).toMatchObject({
      mutate: 'partial',
      notRun: ['new file over 1 MiB not read: pkgA/src/big.test.mjs'],
    });
  }, 120_000);

  it('F-214: code of a package without vitest is not judged by a test of another package', async () => {
    const { root, base } = monorepo();
    write(root, {
      'pkgB/src/b.mjs': CODE,
      'pkgA/src/a.mjs': CODE,
      'pkgA/src/a.test.mjs': WEAK,
    });
    const got = await delegatedMutateRung(liveTask(base), step(root));
    // Мутант кода pkgA судится его тестом (слабый → выживший); мутант кода pkgB — чужим тестом не судится.
    expect(got.facts).toMatchObject({ mutate: 'red', mutants: 2, survived: 1 });
    expect(got.refusal?.reason).toContain('pkgA/src/a.mjs');
    expect(got.refusal?.reason).not.toContain('pkgB/src/b.mjs');
  }, 120_000);
});

describe('stage 18 P2 round 3: the L4 queue is bounded', () => {
  it('a task that ended while queued does not mutate its copy; many specs shrink the mutant cap', async () => {
    const { root, base } = monorepo();
    const lines = Array.from({ length: 8 }, (_, i) => `export const f${i} = (a) => a + ${i};`);
    write(root, {
      'pkgA/src/a.mjs': `${lines.join('\n')}\n`,
      'pkgA/src/a.test.mjs': WEAK,
      'pkgA/src/b.test.mjs': WEAK,
      'pkgA/src/c.test.mjs': WEAK,
    });
    const got = await delegatedMutateRung(liveTask(base, 'cancelled'), step(root));
    // 20 строк плана на 3 теста — 6 мутантов, не 10.
    expect(got).toEqual({
      facts: {
        mutate: 'not run: task ended (cancelled) while queued for L4',
        mutants: 6,
        mutantCap: 6,
      },
    });
    expect(readFileSync(join(root, 'pkgA/src/a.mjs'), 'utf8')).toBe(`${lines.join('\n')}\n`);
  });

  it('a turn that waited past the limit is not run; the wait is in the facts', async () => {
    const { root, base } = monorepo();
    write(root, { 'pkgA/src/a.mjs': CODE, 'pkgA/src/a.test.mjs': WEAK });
    let calls = 0;
    const now = (): number => (calls++ === 0 ? 0 : L4_WAIT_LIMIT_MS + 1);
    const got = await delegatedMutateRung(liveTask(base), step(root), { now });
    expect(got).toEqual({
      facts: {
        mutate: 'not run: waited 30 min in the L4 queue (limit 30 min)',
        mutants: 1,
        queuedMs: L4_WAIT_LIMIT_MS + 1,
      },
    });
  });
});

/**
 * Занять очередь L4 прогоном, который держит её, пока тест не отпустит. Раньше держатель шёл
 * фиксированные 1,5 с, а тест мерил время по часам: под занятым процессором подготовка ступени
 * съедала этот запас, и «отказ, пока впереди идёт прогон» краснел, хотя отказ был верный.
 * Теперь доказательство — `released` ещё ложь, когда ступень ответила. Потолок 30 с не даёт
 * держателю пережить сломанный тест и тоже ставит `released`: ступень, дождавшаяся конца
 * прогона впереди, краснит тест и тогда.
 */
function holdQueue(): { ahead: Promise<unknown>; release: () => void; released: () => boolean } {
  const dir = repo();
  const judge = fakeRunner(dir, byBehaviour);
  let free = false;
  let open: () => void = () => {};
  const gate = new Promise<void>((done) => {
    open = () => {
      free = true;
      done();
    };
    setTimeout(open, 30_000).unref?.();
  });
  const ahead = runPlanInTurn([row('a + b', 'a - b')], {
    root: dir,
    runner: {
      run: async (r, ctx) => {
        await gate;
        return judge.run(r, ctx);
      },
    },
  }).catch(() => undefined);
  return {
    ahead,
    release: () => open(),
    released: () => free,
  };
}

describe('stage 18 P2 round 4: the L4 queue, the row cap and a late mutator failure', () => {
  it('a task cancelled while queued leaves the queue at once, not when the run ahead ends', async () => {
    const { root, base } = monorepo();
    write(root, { 'pkgA/src/a.mjs': CODE, 'pkgA/src/a.test.mjs': WEAK });
    const hold = holdQueue();
    try {
      const task = liveTask(base);
      const rung = delegatedMutateRung(task, step(root), { pollMs: 20 });
      await new Promise((done) => setTimeout(done, 100));
      (task.state as { ended: string | null }).ended = 'cancelled';
      const got = await rung;
      expect(hold.released()).toBe(false);
      expect(got.facts.mutate).toBe('not run: task ended (cancelled) while queued for L4');
      expect(readFileSync(join(root, 'pkgA/src/a.mjs'), 'utf8')).toBe(CODE);
    } finally {
      hold.release();
      await hold.ahead;
    }
  }, 60_000);

  it('a short wait limit refuses the waiter while the run ahead still goes', async () => {
    const { root, base } = monorepo();
    write(root, { 'pkgA/src/a.mjs': CODE, 'pkgA/src/a.test.mjs': WEAK });
    const hold = holdQueue();
    try {
      const got = await delegatedMutateRung(liveTask(base), step(root), {
        pollMs: 20,
        waitLimitMs: 100,
      });
      expect(hold.released()).toBe(false);
      // Предел 100 мс называется миллисекундами, а не округляется до «0 s» (F-187).
      expect(got.facts.mutate).toMatch(
        /^not run: waited \d+ (ms|s) in the L4 queue \(limit 100 ms\)$/,
      );
    } finally {
      hold.release();
      await hold.ahead;
    }
  }, 60_000);

  it('more tests than the row cap: one mutant, the nearest 20 tests run, the rest named', async () => {
    const { root, base } = monorepo();
    const far = Array.from({ length: 2 }, (_, i) => [`pkgA/far/t${i}.test.mjs`, WEAK]);
    const near = Array.from({ length: 20 }, (_, i) => [`pkgA/src/t${i}.test.mjs`, WEAK]);
    write(root, { 'pkgA/src/a.mjs': CODE, ...Object.fromEntries([...far, ...near]) });
    const got = await delegatedMutateRung(liveTask(base, 'cancelled'), step(root));
    expect(got.facts).toMatchObject({ mutants: 1, mutantCap: 1 });
    expect(got.facts.mutate).toBe(
      `not run: 2 tests over the row cap ${L4_ROW_CAP}: pkgA/far/t0.test.mjs, pkgA/far/t1.test.mjs; task ended (cancelled) while queued for L4`,
    );
  });

  it('a later package whose mutator fails does not hide the survivor of the package that ran', async () => {
    const { root, base } = monorepo();
    const entry = findVitestEntry(dirname(fileURLToPath(import.meta.url)))!;
    mkdirSync(join(root, 'pkgB', 'node_modules'), { recursive: true });
    symlinkSync(
      realpathSync(dirname(entry)),
      join(root, 'pkgB', 'node_modules', 'vitest'),
      'junction',
    );
    write(root, {
      'pkgA/src/a.mjs': CODE,
      'pkgA/src/a.test.mjs': WEAK,
      'pkgB/src/b.test.mjs': "it('b', () => {});\n",
    });
    const task = liveTask(base);
    const got = await delegatedMutateRung(task, step(root), {
      runnerFor: (e, pkg) =>
        pkg.endsWith('pkgB')
          ? { run: () => Promise.reject(new Error('runner broke')) }
          : vitestRunner({ entry: e, cwd: pkg }),
    });
    expect(got.refusal?.reason).toMatch(/runner broke/);
    expect(got.refusal?.reason).toMatch(/mutant pkgA\/src\/a\.mjs:1 .* survived/);
    expect(
      task.append.mock.calls.map(([e]) => (e as { data: { signal: string } }).data.signal),
    ).toEqual([WEAK_TEST_SIGNAL]);
    expect(readFileSync(join(root, 'pkgA/src/a.mjs'), 'utf8')).toBe(CODE);
  }, 120_000);
});

/** Второму пакету копии — свой vitest (связь на vitest ядра), как у `pkgA` монорепо. */
function withVitest(root: string, pkg: string): void {
  const entry = findVitestEntry(dirname(fileURLToPath(import.meta.url)))!;
  mkdirSync(join(root, pkg, 'node_modules'), { recursive: true });
  symlinkSync(realpathSync(dirname(entry)), join(root, pkg, 'node_modules', 'vitest'), 'junction');
}

/** Оба пакета со слабым тестом своего кода: `pkgA` идёт первым, `pkgB` — за ним. */
function twoWeakPackages(): { root: string; base: string } {
  const { root, base } = monorepo();
  withVitest(root, 'pkgB');
  write(root, {
    'pkgA/src/a.mjs': CODE,
    'pkgA/src/a.test.mjs': WEAK,
    'pkgB/src/a.mjs': CODE,
    'pkgB/src/a.test.mjs': WEAK,
  });
  return { root, base };
}

describe('stage 18 P2 round 4c: one wait budget per delegate turn, a mutator failure stops the turn', () => {
  it('the wait limit is one per delegate turn: a package whose own wait is short is not run once the turn used the limit', async () => {
    const { root, base } = twoWeakPackages();
    // Каждый пакет ждёт в очереди 0,55 предела: сам по себе под пределом, вдвоём — за ним.
    const step55 = Math.round(L4_WAIT_LIMIT_MS * 0.55);
    let t = 0;
    const now = (): number => (t += step55);
    const ranB = vi.fn();
    const got = await delegatedMutateRung(liveTask(base), step(root), {
      now,
      runnerFor: (e, pkg) =>
        pkg.endsWith('pkgB')
          ? {
              run: () => {
                ranB();
                return Promise.reject(new Error('pkgB ran'));
              },
            }
          : vitestRunner({ entry: e, cwd: pkg }),
    });
    expect(ranB).not.toHaveBeenCalled();
    expect(got.facts).toMatchObject({
      mutate: 'red',
      notRun: ['waited 33 min in the L4 queue (limit 30 min)'],
      queuedMs: 2 * step55,
    });
    expect(got.refusal?.code).toBe('delegated-weak-test');
  }, 120_000);

  it('a mutator failure in the first package stops the turn: the next package is never run', async () => {
    const { root, base } = twoWeakPackages();
    const ranB = vi.fn();
    const got = await delegatedMutateRung(liveTask(base), step(root), {
      runnerFor: (_e, pkg) =>
        pkg.endsWith('pkgB')
          ? {
              run: () => {
                ranB();
                return Promise.reject(new Error('pkgB ran'));
              },
            }
          : { run: () => Promise.reject(new Error('runner broke')) },
    });
    expect(got.refusal?.reason).toMatch(/runner broke/);
    expect(got.refusal?.reason).not.toMatch(/pkgB ran/);
    expect(ranB).not.toHaveBeenCalled();
    expect(readFileSync(join(root, 'pkgA/src/a.mjs'), 'utf8')).toBe(CODE);
    expect(readFileSync(join(root, 'pkgB/src/a.mjs'), 'utf8')).toBe(CODE);
  }, 120_000);
});

describe('stage 18 review F-192: the L4 run has a time budget, rows past it are not run, never refused', () => {
  /** Раннер, зелёный всегда (тест слабый: мутант выживает); `onCall` двигает часы бюджета. */
  const greenRunner = (onCall: (n: number) => void = () => undefined) => {
    let calls = 0;
    return {
      run: async () => {
        calls += 1;
        onCall(calls);
        return {
          kind: 'ran' as const,
          tests: [{ path: 'a > adds', status: 'passed' as const }],
          fileErrors: [],
          exit: 0,
        };
      },
    };
  };

  it('the budget spent in the first package: the next package is not run, named "not run — time"; a mutant left without its cut test is not judged survived', async () => {
    const { root, base } = twoWeakPackages();
    let clock = 0;
    const ranB = vi.fn();
    const got = await delegatedMutateRung(liveTask(base), step(root), {
      budgetMs: 1000,
      budgetNow: () => clock,
      runnerFor: (_e, pkg) =>
        pkg.endsWith('pkgB')
          ? greenRunner(ranB)
          : // baseline и мутант пакета A сделаны; к ним прошло больше бюджета
            greenRunner((n) => {
              if (n === 2) clock = 5000;
            }),
    });
    // Пакет B за бюджетом: его тест не запускается вовсе, ряд назван «не прогнан — время».
    expect(ranB).not.toHaveBeenCalled();
    // F-128: мутант A остался без теста пакета B (за сроком) и убившего нет — «выжившим» по одному
    // тесту он не судится, ступень называет факт «не прогнана — время», отказа нет.
    expect(got.refusal).toBeUndefined();
    expect(String(got.facts.mutate)).toMatch(/^not run: .*not run — time/);
    expect(readFileSync(join(root, 'pkgB/src/a.mjs'), 'utf8')).toBe(CODE);
    expect(readFileSync(join(root, 'pkgA/src/a.mjs'), 'utf8')).toBe(CODE);
  }, 120_000);

  it('everything past the budget: the rung is "not run — time" — a fact, not a refusal', async () => {
    const { root, base } = monorepo();
    write(root, { 'pkgA/src/a.mjs': CODE, 'pkgA/src/a.test.mjs': WEAK });
    let clock = 0;
    const got = await delegatedMutateRung(liveTask(base), step(root), {
      budgetMs: 1000,
      budgetNow: () => clock,
      runnerFor: () => ({
        run: async () => {
          clock += 5000;
          return {
            kind: 'ran' as const,
            tests: [{ path: 'a > adds', status: 'passed' as const }],
            fileErrors: [],
            exit: 0,
          };
        },
      }),
    });
    // Базовый прогон занял весь бюджет: мутантный прогон не начат.
    expect(got.refusal).toBeUndefined();
    expect(String(got.facts.mutate)).toMatch(/^not run: .*not run — time/);
  }, 120_000);

  it('F-215: the fact prints the budget that was applied, not the default one', async () => {
    const { root, base } = monorepo();
    write(root, { 'pkgA/src/a.mjs': CODE, 'pkgA/src/a.test.mjs': WEAK });
    let clock = 0;
    const got = await delegatedMutateRung(liveTask(base), step(root), {
      budgetMs: 1000,
      budgetNow: () => clock,
      runnerFor: () => greenRunner(() => (clock += 5000)),
    });
    expect(JSON.stringify(got.facts.mutate)).toContain('L4 budget 1 s)');
    expect(JSON.stringify(got.facts.mutate)).not.toContain('10 min');
  }, 120_000);

  it('F-210: a run gets the smaller of the one-run limit and what is left of the budget', async () => {
    const { root, base } = monorepo();
    write(root, { 'pkgA/src/a.mjs': CODE, 'pkgA/src/a.test.mjs': WEAK });
    const seen: number[] = [];
    await delegatedMutateRung(liveTask(base), step(root), {
      budgetMs: 100_000,
      budgetNow: () => 0,
      runnerFor: (_e, _p, limitMs) => ({
        run: async () => {
          seen.push(limitMs());
          return greenRunner().run();
        },
      }),
    });
    // Остаток срока 100 с меньше предела одного прогона (5 мин): прогон получает остаток.
    expect(seen.length).toBeGreaterThan(0);
    expect(new Set(seen)).toEqual(new Set([100_000]));
    const roomy = monorepo();
    write(roomy.root, { 'pkgA/src/a.mjs': CODE, 'pkgA/src/a.test.mjs': WEAK });
    const wide: number[] = [];
    await delegatedMutateRung(liveTask(roomy.base), step(roomy.root), {
      budgetMs: 3_600_000,
      budgetNow: () => 0,
      runnerFor: (_e, _p, limitMs) => ({
        run: async () => {
          wide.push(limitMs());
          return greenRunner().run();
        },
      }),
    });
    expect(new Set(wide)).toEqual(new Set([300_000]));
  }, 120_000);
});

describe('stage 18 P2 round 4: L4 budget', () => {
  const line = (file: string): AddedLine => ({ file, line: 1, text: 'x' });
  it('runnable tests only count; past the cap the nearest tests stay and one mutant is planned', () => {
    const specs = Array.from({ length: 25 }, (_, i) =>
      i < 5 ? `p/other/o${i}.test.ts` : `p/src/s${i}.test.ts`,
    );
    const got = l4Budget([line('p/src/code.ts'), ...specs.map(line)], () => true);
    expect(got.cap).toBe(1);
    expect(got.dropped).toEqual(specs.slice(0, 5));
    expect(got.added.map((a) => a.file)).toEqual(['p/src/code.ts', ...specs.slice(5)]);
    // Тесты пакета без vitest предел не урезают.
    const mixed = l4Budget(
      [line('p/src/code.ts'), line('p/src/a.test.ts'), line('q/b.test.ts'), line('q/c.test.ts')],
      (spec) => spec.startsWith('p/'),
    );
    expect(mixed).toMatchObject({ cap: 10, dropped: [] });
    expect(l4Budget([line('p/src/code.ts'), ...specs.slice(0, 3).map(line)], () => true).cap).toBe(
      6,
    );
  });
});

describe('stage 18 fix loop: the time budget is a structural fact, never a refusal and never green', () => {
  const STRONG_A =
    "import { add } from './a.mjs';\nit('adds', () => { expect(add(1, 2)).toBe(3); });\n";
  const ok = (status: 'passed' | 'failed' = 'passed') => ({
    kind: 'ran' as const,
    tests: [{ path: 'a > adds', status }],
    fileErrors: [],
    exit: status === 'passed' ? 0 : 1,
  });
  /** Раннер по тексту кода копии: мутант `a - b` падает, как убил бы сильный тест. */
  const bySource = (pkg: string, onCall: () => void = () => undefined) => ({
    run: async () => {
      onCall();
      return ok(
        readFileSync(join(pkg, 'src/a.mjs'), 'utf8').includes('a - b') ? 'failed' : 'passed',
      );
    },
  });
  const TIME = /not run — time/;

  it('F-21: a real vitest run killed by the cut remainder of the budget is "not run — time", not a red test', async () => {
    const { root, base } = monorepo();
    write(root, { 'pkgA/src/a.mjs': CODE, 'pkgA/src/a.test.mjs': STRONG_A });
    // Остатка срока не хватает на запуск vitest: прогон убит остатком, а не сам красный.
    const got = await delegatedMutateRung(liveTask(base), step(root), { budgetMs: 300 });
    expect(got.refusal).toBeUndefined();
    expect(String(got.facts.mutate)).toMatch(/^not run: .*not run — time/);
    expect(readFileSync(join(root, 'pkgA/src/a.mjs'), 'utf8')).toBe(CODE);
  }, 120_000);

  it('F-22: a mutant run killed by the cut remainder is not a survivor', async () => {
    const { root, base } = monorepo();
    write(root, { 'pkgA/src/a.mjs': CODE, 'pkgA/src/a.test.mjs': STRONG_A });
    // Часы: база получает весь срок, на прогоне мутанта остаётся 1 мс.
    let calls = 0;
    const budgetNow = (): number => {
      calls += 1;
      return calls <= 2 ? 0 : 599_999;
    };
    const got = await delegatedMutateRung(liveTask(base), step(root), { budgetNow });
    expect(got.refusal).toBeUndefined();
    expect(got.facts).toMatchObject({ mutants: 1 });
    expect(String(got.facts.mutate)).toMatch(/^not run: .*not run — time/);
    expect(readFileSync(join(root, 'pkgA/src/a.mjs'), 'utf8')).toBe(CODE);
  }, 120_000);

  it('F-22: a base run cut by the budget is not kept as red for the next rows of the same test', async () => {
    const { root, base } = monorepo();
    write(root, {
      'pkgA/src/a.mjs':
        'export const add = (a, b) => a + b;\nexport const inc = (a, b) => a + b + 1;\n',
      'pkgA/src/a.test.mjs': STRONG_A,
    });
    let calls = 0;
    const got = await delegatedMutateRung(liveTask(base), step(root), {
      budgetMs: 1000,
      runnerFor: () => ({
        run: async () => {
          calls += 1;
          // Прогон убит пределом: он урезан остатком срока (1000 мс < 5 мин).
          return {
            kind: 'not-run' as const,
            reason: 'vitest: timeout after 999 ms',
            timedOut: true,
          };
        },
      }),
    });
    // Ни один ряд не красный и не выживший; обрезанная база не кэшируется: второй ряд прогнан сам.
    expect(got.refusal).toBeUndefined();
    expect(String(got.facts.mutate)).toMatch(/^not run: .*not run — time/);
    expect(calls).toBe(2);
  }, 120_000);

  it('F-49: a red delegate test titled like the time-up reason is still refused', async () => {
    const { root, base } = monorepo();
    write(root, {
      'pkgA/src/a.mjs': CODE,
      'pkgA/src/a.test.mjs':
        "import { add } from './a.mjs';\nit('x not run — time', () => { add(1, 2); throw new Error('red'); });\n",
    });
    const got = await delegatedMutateRung(liveTask(base), step(root));
    expect(got.refusal).toMatchObject({ ok: false, code: 'delegated-weak-test' });
    expect(got.refusal?.reason).toMatch(/red without a mutant/);
  }, 120_000);

  it('F-145: a survivor whose detail carries the time-up text is still a survivor', async () => {
    const { root, base } = monorepo();
    write(root, { 'pkgA/src/a.mjs': CODE, 'pkgA/src/a.test.mjs': STRONG_A });
    const got = await delegatedMutateRung(liveTask(base), step(root), {
      runnerFor: (_e, pkg) => ({
        run: async () =>
          readFileSync(join(pkg, 'src/a.mjs'), 'utf8').includes('a - b')
            ? {
                kind: 'ran' as const,
                tests: [],
                fileErrors: ['Failed to load url ./not run — time.mjs'],
                exit: 1,
              }
            : ok(),
      }),
    });
    expect(got.refusal?.code).toBe('delegated-weak-test');
    expect(got.refusal?.reason).toMatch(/survived/);
    expect(got.facts).toMatchObject({ mutate: 'red', survived: 1 });
  }, 120_000);

  it('F-126: any row past the budget makes the result partial, never green', async () => {
    const { root, base } = twoWeakPackages();
    let clock = 0;
    const ranB = vi.fn();
    const got = await delegatedMutateRung(liveTask(base), step(root), {
      budgetMs: 10 * 60_000,
      budgetNow: () => clock,
      runnerFor: (_e, pkg) =>
        pkg.endsWith('pkgB')
          ? bySource(pkg, ranB)
          : bySource(pkg, () => {
              clock += 5 * 60_000 + 1;
            }),
    });
    expect(ranB).not.toHaveBeenCalled();
    expect(got.refusal).toBeUndefined();
    expect(got.facts).toMatchObject({ mutate: 'partial', killed: 1, survived: 0 });
    expect(JSON.stringify(got.facts.notRun)).toMatch(TIME);
  }, 120_000);

  it('F-127: the time a package waits in the L4 queue behind a foreign run does not spend the budget', async () => {
    const { root, base } = twoWeakPackages();
    let clock = 0;
    const foreignDir = repo();
    let foreign: Promise<unknown> | undefined;
    const ranB = vi.fn();
    const got = await delegatedMutateRung(liveTask(base), step(root), {
      budgetNow: () => clock,
      runnerFor: (_e, pkg) =>
        pkg.endsWith('pkgB')
          ? bySource(pkg, ranB)
          : bySource(pkg, () => {
              // Чужая задача встаёт в очередь за пакетом A; её прогон идёт 11 минут по часам срока.
              foreign ??= runPlanInTurn(
                [row('a + b', 'a - b')],
                {
                  root: foreignDir,
                  runner: fakeRunner(foreignDir, (source) => {
                    clock += 11 * 60_000;
                    return byBehaviour(source);
                  }),
                },
                {},
              );
            }),
    });
    await foreign;
    expect(ranB).toHaveBeenCalled();
    expect(String(got.facts.notRun ?? '')).not.toMatch(TIME);
    expect(got.facts).toMatchObject({ mutate: 'green', killed: 2 });
  }, 120_000);

  it('F-128: a mutant whose second test was cut by the budget is not judged a survivor by the first', async () => {
    const { root, base } = monorepo();
    write(root, {
      'pkgA/src/a.mjs': CODE,
      'pkgA/src/a1.test.mjs': STRONG_A,
      'pkgA/src/a2.test.mjs': STRONG_A,
    });
    let clock = 0;
    const got = await delegatedMutateRung(liveTask(base), step(root), {
      budgetMs: 10 * 60_000,
      budgetNow: () => clock,
      runnerFor: (_e, pkg) => ({
        run: async (r) => {
          const mutated = readFileSync(join(pkg, 'src/a.mjs'), 'utf8').includes('a - b');
          if (mutated && r.spec.endsWith('a1.test.mjs')) clock += 11 * 60_000;
          // a1 мутанта не убивает; a2 убил бы, но срок вышел до него.
          return ok(mutated && r.spec.endsWith('a2.test.mjs') ? 'failed' : 'passed');
        },
      }),
    });
    expect(got.refusal).toBeUndefined();
    expect(String(got.facts.mutate)).toMatch(/^not run: .*not run — time/);
  }, 120_000);
});
