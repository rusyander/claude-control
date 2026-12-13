import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { byBehaviour, fakeRunner, repo, row, scopeOf, stateDir } from './__fixtures__/plan-repo.ts';
import { platformMutateIo } from './io.ts';
import type { MutateIo, TestRunner } from './mutate.types.ts';
import { runPlan } from './run.ts';

/**
 * Слова исходов прогона мутантов (F-114): строки читает агент, а не код выхода, поэтому каждая
 * причина «не применён» / «база красная» / отказ названа своим текстом. Прежние тесты закрепляли
 * исходы и часть слов; здесь — те, чей откат оставлял набор зелёным.
 */

describe('verifier/mutate run: reasons are named in words', () => {
  it('a plan row naming a missing file or a folder is not-applied with the reason, nothing is written', async () => {
    const dir = repo();
    const gone = { ...row('a + b', 'a - b'), file: 'src/gone.mjs' };
    const folder = { ...row('a + b', 'a - b'), file: 'src' };
    const results = await runPlan([gone, folder], {
      root: dir,
      runner: fakeRunner(dir, byBehaviour),
    });
    expect(results.map((r) => r.outcome)).toEqual(['not-applied', 'not-applied']);
    expect(results[0]?.detail).toMatch(/^file .*gone\.mjs does not exist$/);
    expect(results[1]?.detail).toMatch(/^file is unreadable: /);
  });

  it('a baseline that finds no test under the name is baseline-red and says so', async () => {
    const dir = repo();
    const empty: TestRunner = {
      run: async () => ({ kind: 'ran', tests: [], fileErrors: [], exit: 0 }),
    };
    const results = await runPlan([row('a + b', 'a - b')], { root: dir, runner: empty });
    expect(results[0]).toMatchObject({
      outcome: 'baseline-red',
      detail: 'no test with that name (or skipped)',
    });
  });

  it('a file that does not read back as the original after the mutant is a refusal naming it, though the restore itself held', async () => {
    const dir = repo();
    const real = platformMutateIo();
    let reads = 0;
    const io: MutateIo = {
      ...real,
      readBytes: (path) => {
        const got = real.readBytes(path);
        // Чтения файла: исходный, сверка после базы, сверка возврата — на третьем ответ искажён.
        if (path.endsWith('sum.mjs') && (reads += 1) === 3) return { value: Buffer.from('zzz') };
        return got;
      },
    };
    await expect(
      runPlan([row('a + b', 'a - b')], { root: dir, runner: fakeRunner(dir, byBehaviour), io }),
    ).rejects.toThrow(/sum\.mjs did not return to the original after the mutant/);
  });

  it('a tree held by a live foreign run says who holds it while the run waits, and goes on when it lets go', async () => {
    const dir = repo();
    const foreign = 4_000_001;
    mkdirSync(stateDir(dir), { recursive: true });
    writeFileSync(
      join(stateDir(dir), `journal-${foreign}.json`),
      JSON.stringify({
        pid: foreign,
        scope: scopeOf(dir),
        started: '2026-10-29T00:00:00.000Z',
        cmd: 'x',
        files: {},
      }),
    );
    const real = platformMutateIo();
    let alive = true;
    const io: MutateIo = {
      ...real,
      pidAlive: (pid) => (pid === foreign ? alive : real.pidAlive(pid)),
    };
    const lines: string[] = [];
    const results = await runPlan([row('a + b', 'a - b')], {
      root: dir,
      runner: fakeRunner(dir, byBehaviour),
      io,
      waitMs: 30_000,
      progress: (line) => {
        lines.push(line);
        if (/held by pid/.test(line)) alive = false;
      },
    });
    expect(lines).toContain(`mutate: the tree is held by pid ${foreign} — waiting`);
    expect(results.map((r) => r.outcome)).toEqual(['killed']);
  }, 30_000);
});
