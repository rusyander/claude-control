import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { runPlan } from './run.ts';
import { findVitestEntry, vitestRunner } from './vitest-runner.ts';

/**
 * Самопроверка мутанта на настоящем vitest (план зоны B: killed / survived / not-applied /
 * baseline-red): одноразовый репозиторий в temp, тесты без импорта vitest (`--globals`), раннер —
 * тот же vitest, что у ядра. Судит json-отчёт: убит = названный тест упал на своём утверждении.
 */

const SOURCE = [
  'export const add = (a, b) => a + b;',
  'export const mul = (a, b) => a * b;',
  '',
].join('\n');
const SPEC = [
  "import { add, mul } from './src/sum.mjs';",
  "describe('sum', () => {",
  "  it('adds', () => { expect(add(1, 2)).toBe(3); });",
  "  it('weak', () => { expect(typeof mul(2, 3)).toBe('number'); });",
  "  it('red', () => { expect(add(1, 1)).toBe(3); });",
  '});',
  '',
].join('\n');

describe('verifier/mutate on real vitest', () => {
  it('a throwaway repo: killed, survived, not-applied, baseline-red and a non-compiling mutant (survived, named) — file restored', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mut-int-'));
    expect(spawnSync('git', ['init', '-q'], { cwd: dir }).status).toBe(0);
    mkdirSync(join(dir, 'src'));
    writeFileSync(join(dir, 'src', 'sum.mjs'), SOURCE);
    writeFileSync(join(dir, 'sum.test.mjs'), SPEC);
    const here = dirname(fileURLToPath(import.meta.url));
    const entry = findVitestEntry(here);
    expect(entry).toBeDefined();
    const row = (find: string, replace: string, test: string) => ({
      file: 'src/sum.mjs',
      find,
      replace,
      test,
      spec: 'sum.test.mjs',
    });
    const results = await runPlan(
      [
        row('a + b', 'a - b', 'sum > adds'),
        row('a * b', 'a + b', 'sum > weak'),
        row('no such text', 'x', 'sum > adds'),
        row('a * b', 'a / b', 'sum > red'),
        row('a + b;', 'a + ;', 'sum > adds'),
      ],
      { root: dir, runner: vitestRunner({ entry: entry ?? '', extraArgs: ['--globals'] }) },
    );
    expect(results.map((r) => [r.outcome, r.detail.split(':')[0]])).toEqual([
      ['killed', 'failed'],
      ['survived', 'test green with the mutant (exit 0)'],
      ['not-applied', 'find occurs 0 times, exactly 1 is needed'],
      ['baseline-red', 'red without a mutant'],
      ['survived', 'not killed by a test'],
    ]);
    expect(readFileSync(join(dir, 'src', 'sum.mjs'), 'utf8')).toBe(SOURCE);
  }, 180_000);

  it('F-363 a root test file whose name starts with "--" is a file filter, not an option', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mut-dash-'));
    expect(spawnSync('git', ['init', '-q'], { cwd: dir }).status).toBe(0);
    mkdirSync(join(dir, 'src'));
    writeFileSync(join(dir, 'src', 'sum.mjs'), SOURCE);
    writeFileSync(join(dir, '--sum.test.mjs'), SPEC.replace("it('red'", "it.skip('red'"));
    const entry = findVitestEntry(dirname(fileURLToPath(import.meta.url)));
    const [result] = await runPlan(
      [
        {
          file: 'src/sum.mjs',
          find: 'a + b',
          replace: 'a - b',
          test: '*',
          spec: '--sum.test.mjs',
        },
      ],
      { root: dir, runner: vitestRunner({ entry: entry ?? '', extraArgs: ['--globals'] }) },
    );
    expect(result?.outcome).toBe('killed');
  }, 180_000);

  it('F-363 the report of a "-x" file filter is read for that file only: a same-named test of a neighbour file does not kill the mutant', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mut-dash2-'));
    expect(spawnSync('git', ['init', '-q'], { cwd: dir }).status).toBe(0);
    mkdirSync(join(dir, 'src'));
    mkdirSync(join(dir, 'sub'));
    writeFileSync(join(dir, 'src', 'sum.mjs'), SOURCE);
    const body = (from: string, check: string): string =>
      [
        `import { add } from '${from}';`,
        "describe('sum', () => {",
        `  it('adds', () => { ${check} });`,
        '});',
        '',
      ].join('\n');
    // Названный файл слаб (тип, не значение); сосед `sub/-x.test.mjs` под тем же именем строг.
    writeFileSync(
      join(dir, '-x.test.mjs'),
      body('./src/sum.mjs', "expect(typeof add(1, 2)).toBe('number');"),
    );
    writeFileSync(
      join(dir, 'sub', '-x.test.mjs'),
      body('../src/sum.mjs', 'expect(add(1, 2)).toBe(3);'),
    );
    const entry = findVitestEntry(dirname(fileURLToPath(import.meta.url)));
    const [result] = await runPlan(
      [
        {
          file: 'src/sum.mjs',
          find: 'a + b',
          replace: 'a - b',
          test: 'sum > adds',
          spec: '-x.test.mjs',
        },
      ],
      { root: dir, runner: vitestRunner({ entry: entry ?? '', extraArgs: ['--globals'] }) },
    );
    expect(result?.outcome).toBe('survived');
  }, 180_000);

  it('F-364 a test whose full name starts with "--" is a name pattern, not an option', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mut-name-'));
    expect(spawnSync('git', ['init', '-q'], { cwd: dir }).status).toBe(0);
    mkdirSync(join(dir, 'src'));
    writeFileSync(join(dir, 'src', 'sum.mjs'), SOURCE);
    writeFileSync(join(dir, 'sum.test.mjs'), SPEC.replace("describe('sum'", "describe('--sum'"));
    const entry = findVitestEntry(dirname(fileURLToPath(import.meta.url)));
    const [result] = await runPlan(
      [
        {
          file: 'src/sum.mjs',
          find: 'a + b',
          replace: 'a - b',
          test: '--sum > adds',
          spec: 'sum.test.mjs',
        },
      ],
      { root: dir, runner: vitestRunner({ entry: entry ?? '', extraArgs: ['--globals'] }) },
    );
    expect(result?.outcome).toBe('killed');
  }, 180_000);
});
