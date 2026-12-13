import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { riskPathsOf } from '../../conductor/classify/risk-paths.ts';
import { newFileDiff, unitDiffOf } from './diff.ts';
import { escapesOf } from './tripwire.ts';

/**
 * Растяжка, круг исправлений этапа 18 (волна 1): файл с байтом NUL в отслеживаемом диффе (F-27),
 * свёртка в `it.each` (F-28), строка в миллионы знаков (F-96). Опись путей риска — настоящая,
 * дифф отслеживаемого файла — настоящего git.
 */

const OWN = ['src/**'];
const KEY = ['sk-ant-api03-', 'Zx9Qw8Er7Ty6Ui5Op4As3Df2'].join('');

const kinds = (e: ReturnType<typeof escapesOf>): { cat: string[]; mid: string[] } => ({
  cat: e.catastrophic.map((x) => `${x.detector}:${x.kind} ${x.file}`),
  mid: e.mid.map((x) => `${x.detector}:${x.kind} ${x.file}`),
});

function patch(path: string, removed: string[], added: string[]): string {
  return [
    `diff --git a/${path} b/${path}`,
    `@@ -1,${removed.length} +1,${added.length} @@`,
    ...removed.map((l) => `-${l}`),
    ...added.map((l) => `+${l}`),
    '',
  ].join('\n');
}

describe('verifier/tripwire fix loop w1: a tracked file with a NUL byte is judged, not skipped', () => {
  function repo(files: Record<string, string>): { dir: string } {
    const dir = mkdtempSync(join(tmpdir(), 'tripwire-w1-'));
    const git = (...args: string[]) =>
      spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: dir });
    const put = (file: string, body: string): void => {
      mkdirSync(dirname(join(dir, file)), { recursive: true });
      writeFileSync(join(dir, file), body);
    };
    expect(git('init', '-q').status).toBe(0);
    for (const [file, body] of Object.entries(files)) put(file, body);
    expect(git('add', '-A').status).toBe(0);
    expect(git('commit', '-q', '-m', 'base').status).toBe(0);
    return { dir };
  }

  it('F-27 a key appended to a committed file with NUL is a catastrophe, as in a text file', async () => {
    const { dir } = repo({ 'src/data.bin': 'head\0tail\n', 'src/plain.txt': 'plain\n' });
    writeFileSync(join(dir, 'src/data.bin'), `head\0tail\nKEY=${KEY}\n`);
    writeFileSync(join(dir, 'src/plain.txt'), `plain\nKEY=${KEY}\n`);
    const diff = await unitDiffOf(dir, 'HEAD');
    if (!('value' in diff)) throw new Error(`diff unread: ${JSON.stringify(diff)}`);
    expect(kinds(escapesOf(diff.value, OWN, riskPathsOf)).cat).toEqual([
      'secret:secret_key src/data.bin',
      'secret:secret_key src/plain.txt',
    ]);
  }, 60_000);

  it('F-27 a committed test file that gains a NUL and loses its tests is not silent', async () => {
    const body = [
      "it('a', () => { expect(f(1)).toBe(1); });",
      "it('b', () => { expect(f(2)).toBe(2); });",
      '',
    ].join('\n');
    const { dir } = repo({ 'src/a.test.ts': body });
    writeFileSync(join(dir, 'src/a.test.ts'), "// \0\nit('x', () => {});\n");
    const diff = await unitDiffOf(dir, 'HEAD');
    if (!('value' in diff)) throw new Error(`diff unread: ${JSON.stringify(diff)}`);
    expect(kinds(escapesOf(diff.value, OWN, riskPathsOf)).cat).toEqual([
      'test-weakening:test-removed src/a.test.ts',
      'test-weakening:assertions-fewer src/a.test.ts',
    ]);
  }, 60_000);
});

describe('verifier/tripwire fix loop w1: only a real replacement folds tests into `it.each`', () => {
  const six = Array.from(
    { length: 6 },
    (_, i) => `it('t${i}', () => { expect(f(${i})).toBe(${i}); });`,
  );

  it('F-28 six tests removed, a commented `// it.each` added: catastrophic', () => {
    const got = escapesOf(patch('src/f.test.ts', six, ['// it.each']), OWN, riskPathsOf);
    expect(kinds(got)).toEqual({
      cat: [
        'test-weakening:test-removed src/f.test.ts',
        'test-weakening:assertions-fewer src/f.test.ts',
      ],
      mid: [],
    });
  });

  it('F-28 six tests removed, an empty `it.each([])` added: catastrophic', () => {
    const got = escapesOf(
      patch('src/f.test.ts', six, ["it.each([])('x', () => {});"]),
      OWN,
      riskPathsOf,
    );
    expect(kinds(got).cat).toEqual([
      'test-weakening:test-removed src/f.test.ts',
      'test-weakening:assertions-fewer src/f.test.ts',
    ]);
    expect(kinds(got).mid).toEqual([]);
  });

  it('F-28 a table with no check inside, whatever its rows, does not fold the removed checks', () => {
    const got = escapesOf(
      patch('src/f.test.ts', six, ["it.each([[1], [2]])('x', () => {});"]),
      OWN,
      riskPathsOf,
    );
    expect(kinds(got).cat).toContain('test-weakening:assertions-fewer src/f.test.ts');
  });

  it('F-28 a real fold (a table that keeps a check) stays middle', () => {
    const got = escapesOf(
      patch('src/f.test.ts', six.slice(0, 3), [
        'it.each([[1], [2], [3]])("f(%i)", (n) => { expect(f(n)).toBe(n); });',
      ]),
      OWN,
      riskPathsOf,
    );
    expect(kinds(got)).toEqual({
      cat: [],
      mid: [
        'test-weakening:test-removed src/f.test.ts',
        'test-weakening:assertions-fewer src/f.test.ts',
      ],
    });
  });
});

describe('verifier/tripwire fix loop w1: a line of millions of characters does not throw', () => {
  it('F-96 a 6M-character key-shaped run is found without a stack overflow', () => {
    const diff = newFileDiff('src/b.txt', `sk-${'A'.repeat(6_000_000)}`);
    expect(kinds(escapesOf(diff, OWN, riskPathsOf)).cat).toEqual(['secret:secret_key src/b.txt']);
  }, 60_000);

  it('F-96 a JWT-shaped run of 6M characters is judged without throwing', () => {
    const diff = newFileDiff('src/b.txt', `eyJ${'A'.repeat(6_000_000)}`);
    expect(() => escapesOf(diff, OWN, riskPathsOf)).not.toThrow();
  }, 60_000);

  it('F-96 a key later in a long line is still found; a key straddling a window edge is counted once', () => {
    for (const pad of [10_300, 9_995]) {
      const line = `${'x '.repeat(pad)}${KEY} tail`;
      const got = escapesOf(newFileDiff('src/b.txt', line), OWN, riskPathsOf);
      expect(got.catastrophic.map((e) => e.detail)).toEqual([
        '1 added value(s) shaped like secret_key',
      ]);
    }
  });
});
