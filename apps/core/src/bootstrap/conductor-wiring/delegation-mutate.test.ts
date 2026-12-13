import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  byBehaviour,
  fakeRunner,
  repo,
  row,
  SOURCE,
} from '../../verifier/mutate/__fixtures__/plan-repo.ts';
import { MutateRefusal, runPlan } from '../../verifier/mutate/index.ts';
import { mutatorFailure, runPlanInTurn } from './delegation-mutate.ts';

/**
 * Ступени L4 одного ядра идут по очереди (этап 18, P2, ревью): прогон мутантов держит замок
 * процесса, и второй делегированный шаг, пришедший к L4 одновременно, без очереди получал отказ
 * «уже идёт» — и как будто слабый тест: повтор на D и запрет делегирования единицы навсегда.
 * Настоящий `runPlan` над двумя деревьями, подделан только раннер теста.
 */

describe('stage 18 P2: L4 runs of one core take turns', () => {
  it('two delegated steps reach L4 at once: both run, the second waits instead of being refused', async () => {
    const a = repo();
    const b = repo();
    const [ra, rb] = await Promise.all([
      runPlanInTurn([row('a + b', 'a - b')], { root: a, runner: fakeRunner(a, byBehaviour) }),
      runPlanInTurn([row('a + b', 'a - b')], { root: b, runner: fakeRunner(b, byBehaviour) }),
    ]);
    expect(ra.map((r) => r.outcome)).toEqual(['killed']);
    expect(rb.map((r) => r.outcome)).toEqual(['killed']);
    for (const dir of [a, b])
      expect(readFileSync(join(dir, 'src', 'sum.mjs'), 'utf8')).toBe(SOURCE);
  });

  it('a failed turn does not block the next one', async () => {
    const a = repo();
    const failed = runPlanInTurn([row('a + b', 'a - b')], {
      root: a,
      runner: { run: () => Promise.reject(new Error('runner broke')) },
    });
    const next = runPlanInTurn([row('a + b', 'a - b')], {
      root: a,
      runner: fakeRunner(a, byBehaviour),
    });
    await expect(failed).rejects.toThrow(/runner broke/);
    expect((await next).map((r) => r.outcome)).toEqual(['killed']);
  });

  it('the wait limit ends the wait itself: a waiter leaves while the run ahead still goes; the next turn still waits for that run', async () => {
    const a = repo();
    const b = repo();
    const c = repo();
    const order: string[] = [];
    const slow = fakeRunner(a, byBehaviour);
    // Прогон впереди держит тест, не часы: он идёт, пока тест его не отпустит.
    let release: () => void = () => undefined;
    const held = new Promise<void>((done) => {
      release = done;
    });
    let firstSettled = false;
    const first = runPlanInTurn([row('a + b', 'a - b')], {
      root: a,
      runner: {
        run: async (r, ctx) => {
          await held;
          return slow.run(r, ctx);
        },
      },
    }).then((res) => {
      firstSettled = true;
      order.push('first');
      return res;
    });
    // Часы ожидания — свои: предел выходит, когда тест переводит их, а не когда загружен процессор.
    let clock = 0;
    // Ворота отказывают один раз: ушедший ход не идёт и тогда, когда они уже пустили бы его.
    let refused = false;
    let waiterRuns = 0;
    const bRunner = fakeRunner(b, byBehaviour);
    const waiter = runPlanInTurn(
      [row('a + b', 'a - b')],
      {
        root: b,
        runner: {
          run: (r, ctx) => {
            waiterRuns += 1;
            return bRunner.run(r, ctx);
          },
        },
      },
      {
        admit: (waited) => {
          if (refused || waited <= 100) return null;
          refused = true;
          return `waited ${waited} ms`;
        },
        now: () => clock,
        pollMs: 20,
      },
    );
    const third = runPlanInTurn([row('a + b', 'a - b')], {
      root: c,
      runner: fakeRunner(c, byBehaviour),
    }).then((res) => {
      order.push('third');
      return res;
    });
    clock = 150;
    // Сломанные ворота (ждущий уходит только в свою очередь) — тупик: ждущий висит, пока прогон
    // впереди не отпущен. Ждём его уход с собственным сроком по настоящим часам, чтобы тупик краснел
    // утверждением за секунды, а не таймаутом vitest в минуты.
    const DEADLINE_MS = 10_000;
    const deadline = Symbol('deadline');
    let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
    const refusal: unknown = await Promise.race([
      waiter.catch((error: unknown) => error),
      new Promise<symbol>((resolve) => {
        deadlineTimer = setTimeout(() => resolve(deadline), DEADLINE_MS);
      }),
    ]);
    clearTimeout(deadlineTimer);
    // Отпустить прогон впереди до утверждения: тупик не должен оставить висящие ходы за тестом.
    if (refusal === deadline) release();
    expect(
      refusal,
      `the waiter did not leave within ${DEADLINE_MS} ms of its wait limit while the run ahead still goes`,
    ).not.toBe(deadline);
    expect(refusal).toBeInstanceOf(MutateRefusal);
    expect((refusal as MutateRefusal).busy).toBe(true);
    expect((refusal as MutateRefusal).message).toContain('waited 150 ms');
    // Ушёл по пределу, пока прогон впереди ещё идёт (тест его не отпускал).
    expect(firstSettled).toBe(false);
    expect(readFileSync(join(b, 'src', 'sum.mjs'), 'utf8')).toBe(SOURCE);
    release();
    expect((await first).map((r) => r.outcome)).toEqual(['killed']);
    expect((await third).map((r) => r.outcome)).toEqual(['killed']);
    expect(order).toEqual(['first', 'third']);
    expect(waiterRuns).toBe(0);
  });
});

describe('stage 18 P2: a mutator failure at L4 — only "busy" is a not-run fact', () => {
  it('another run busy on the tree: files untouched, a fact, no refusal', async () => {
    // Настоящий отказ «занято»: два runPlan в один такт мимо очереди — первый занял слот синхронно.
    const a = repo();
    const first = runPlan([row('a + b', 'a - b')], { root: a, runner: fakeRunner(a, byBehaviour) });
    const busy = await runPlan([row('a + b', 'a - b')], {
      root: a,
      runner: fakeRunner(a, byBehaviour),
    }).catch((e: unknown) => e);
    expect((await first).map((r) => r.outcome)).toEqual(['killed']);
    expect(readFileSync(join(a, 'src', 'sum.mjs'), 'utf8')).toBe(SOURCE);
    expect(busy).toBeInstanceOf(MutateRefusal);
    const got = mutatorFailure(busy);
    expect(got.refusal).toBeUndefined();
    expect(got.facts.mutate).toMatch(/^not run: mutate: a mutant run is already going/);
  });

  it('a refusal that may leave the copy mutated, or any other failure: refused, the piece goes to D', () => {
    const stuck = mutatorFailure(new MutateRefusal('mutate: files did not come back: src/a.ts'));
    expect(stuck.facts).toEqual({ mutate: 'refused' });
    expect(stuck.refusal).toMatchObject({
      ok: false,
      stop: 'step',
      code: 'delegated-weak-test',
      reason: expect.stringContaining('files did not come back: src/a.ts'),
    });
    expect(mutatorFailure(new Error('spawn EPERM')).refusal?.reason).toContain('spawn EPERM');
  });

  it('a thrown value that is not an Error (a string, undefined) is refused with its text (F-188)', () => {
    expect(mutatorFailure('plain failure').refusal?.reason).toContain('plain failure');
    expect(mutatorFailure(undefined).refusal?.reason).toContain('undefined');
  });

  it('the mutator writes its details in English at the source — real runs, no translation map (F-31)', async () => {
    const CYRILLIC = /[Ѐ-ӿ]/;
    const a = repo();
    const runs = await runPlan(
      [
        row('a + b', 'a * b', 'sum > adds'), // survives: the fake judges by "a - b" only
        row('a + b', 'SYNTAX(', 'sum > adds'), // test file does not compile
        row('absent text', 'x'), // find occurs 0 times
        row('a + b', 'a - b'), // killed
      ],
      { root: a, runner: fakeRunner(a, byBehaviour) },
    );
    const details = runs.map((r) => r.detail);
    expect(details).toContain('test green with the mutant (exit 0)');
    expect(details).toContain('find occurs 0 times, exactly 1 is needed');
    expect(details.some((d) => d.startsWith('failed: '))).toBe(true);
    expect(details.some((d) => d.startsWith('not killed by a test: file did not compile'))).toBe(
      true,
    );
    for (const r of runs) expect(r.detail, `${r.outcome}: ${r.detail}`).not.toMatch(CYRILLIC);
    // A tree that is not a git work tree is refused with an English message.
    const notGit = await runPlan([row('a + b', 'a - b')], {
      root: tmpdir(),
      runner: fakeRunner(a, byBehaviour),
    }).catch((e: unknown) => e);
    expect(notGit).toBeInstanceOf(MutateRefusal);
    expect((notGit as MutateRefusal).message).not.toMatch(CYRILLIC);
    expect((notGit as MutateRefusal).message).toMatch(/is not a git work tree/);
    // The failure facts the loop publishes stay English too.
    expect(mutatorFailure(notGit).facts.mutate).not.toMatch(CYRILLIC);
  });
});
