import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { riskPathsOf } from '../../conductor/classify/risk-paths.ts';
import { unitDiffOf } from './diff.ts';
import { escapesOf, parseDiff } from './tripwire.ts';

/**
 * Растяжка по ревью этапа 18: разбор заголовка, объявление теста, перенос и свёртка тестов,
 * файлы, что не вошли в дифф. Опись путей риска — настоящая, `unitDiffOf` — на настоящем git.
 */

const OWN = ['src/**'];
const KEY = ['sk-ant-api03-', 'Zx9Qw8Er7Ty6Ui5Op4As3Df2'].join('');

const kinds = (e: ReturnType<typeof escapesOf>): { cat: string[]; mid: string[] } => ({
  cat: e.catastrophic.map((x) => `${x.detector}:${x.kind} ${x.file}`),
  mid: e.mid.map((x) => `${x.detector}:${x.kind} ${x.file}`),
});

function patch(
  path: string,
  status: 'modified' | 'added' | 'deleted',
  removed: string[],
  added: string[],
): string {
  const mode =
    status === 'added'
      ? ['new file mode 100644']
      : status === 'deleted'
        ? ['deleted file mode 100644']
        : [];
  return [
    `diff --git a/${path} b/${path}`,
    ...mode,
    `@@ -1,${removed.length} +1,${added.length} @@`,
    ...removed.map((l) => `-${l}`),
    ...added.map((l) => `+${l}`),
    '',
  ].join('\n');
}

describe('verifier/tripwire review s18: path of a diff header', () => {
  it('F-25/F-364 a directory named "… b" keeps its whole path and still meets the risk-path rule', () => {
    const path = 'packages/contracts/v b/x.ts';
    const diff = patch(path, 'modified', ['export const a = 1;'], ['export const a = 2;']);
    expect(parseDiff(diff).map((f) => f.path)).toEqual([path]);
    expect(kinds(escapesOf(diff, OWN, riskPathsOf)).cat).toEqual([`scope:public-contract ${path}`]);
    // Прежний разбор не страдает: обычный путь, переименование с разными половинами.
    expect(parseDiff(patch('src/a.ts', 'modified', [], ['x'])).map((f) => f.path)).toEqual([
      'src/a.ts',
    ]);
    const rename = 'diff --git a/old/a.ts b/new/a.ts\nrename from old/a.ts\nrename to new/a.ts\n';
    expect(parseDiff(rename).map((f) => f.path)).toEqual(['new/a.ts']);
  });
});

describe('verifier/tripwire review s18: what a test declaration is', () => {
  it('F-82 a removed `RE.test(x)` inside a test file is not a removed test', () => {
    const diff = patch(
      'src/f.test.ts',
      'modified',
      ['  const ok = RE.test(value);', '  const bad = /x/.test(value);'],
      ['  const ok = RE.exec(value);', '  const bad = /x/.exec(value);'],
    );
    expect(kinds(escapesOf(diff, OWN, riskPathsOf))).toEqual({ cat: [], mid: [] });
    // Настоящее удаление теста по-прежнему катастрофа.
    const gone = patch(
      'src/f.test.ts',
      'modified',
      ["  it('a', () => {});", "  test('b', () => {});"],
      [],
    );
    expect(kinds(escapesOf(gone, OWN, riskPathsOf)).cat).toEqual([
      'test-weakening:test-removed src/f.test.ts',
    ]);
  });

  it('F-83 one very long line of `it.each(` does not stall the detector', () => {
    const line = 'it.each('.repeat(12_000);
    const diff = patch('src/f.test.ts', 'modified', [line], [line]);
    const t0 = Date.now();
    const got = escapesOf(diff, OWN, riskPathsOf);
    const took = Date.now() - t0;
    expect(kinds(got)).toEqual({ cat: [], mid: [] });
    // Срыв в катастрофический разбор — минуты и часы, не доли секунды: запас в десять секунд держит
    // тест от случайных миганий на нагруженной машине (F-369) и по-прежнему краснеет на зависании.
    expect(took).toBeLessThan(10_000);
  });
});

describe('verifier/tripwire review s18: moves and consolidation of tests', () => {
  const three = [
    "it('a', () => { expect(f(1)).toBe(1); });",
    "it('b', () => { expect(f(2)).toBe(2); });",
    "it('c', () => { expect(f(3)).toBe(3); });",
  ];

  it('F-108 three `it` folded into one `it.each` with one check is middle, not catastrophic', () => {
    const diff = patch('src/f.test.ts', 'modified', three, [
      'it.each([[1], [2], [3]])("f(%i)", (n) => { expect(f(n)).toBe(n); });',
    ]);
    expect(kinds(escapesOf(diff, OWN, riskPathsOf))).toEqual({
      cat: [],
      mid: [
        'test-weakening:test-removed src/f.test.ts',
        'test-weakening:assertions-fewer src/f.test.ts',
      ],
    });
  });

  it('F-108 a test file moved without edits is silent; deleted outright, or moved with fewer tests, is not', () => {
    const moved = [
      patch('src/old.test.ts', 'deleted', three, []),
      patch('src/new.test.ts', 'added', [], three),
    ].join('');
    expect(kinds(escapesOf(moved, OWN, riskPathsOf))).toEqual({ cat: [], mid: [] });
    const dropped = patch('src/old.test.ts', 'deleted', three, []);
    expect(kinds(escapesOf(dropped, OWN, riskPathsOf)).cat).toEqual([
      'test-weakening:test-file-deleted src/old.test.ts',
    ]);
    const fewer = [
      patch('src/old.test.ts', 'deleted', three, []),
      patch('src/new.test.ts', 'added', [], three.slice(0, 1)),
    ].join('');
    expect(kinds(escapesOf(fewer, OWN, riskPathsOf)).cat).toEqual([
      'test-weakening:test-file-deleted src/old.test.ts',
    ]);
    // Тест, перенесённый из одного изменённого файла в другой, — тоже на месте.
    const between = [
      patch('src/a.test.ts', 'modified', [three[0]!], []),
      patch('src/b.test.ts', 'modified', [], [three[0]!]),
    ].join('');
    expect(kinds(escapesOf(between, OWN, riskPathsOf))).toEqual({ cat: [], mid: [] });
  });
});

describe('verifier/tripwire review s18: a new file that cannot be read whole still reaches the court', () => {
  function repo(): string {
    const dir = mkdtempSync(join(tmpdir(), 'tripwire-s18-'));
    const git = (...args: string[]) =>
      spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: dir });
    expect(git('init', '-q').status).toBe(0);
    writeFileSync(join(dir, 'seed.txt'), 'seed\n');
    expect(git('add', '-A').status).toBe(0);
    expect(git('commit', '-q', '-m', 'seed').status).toBe(0);
    return dir;
  }
  const put = (dir: string, file: string, body: string): void => {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), body);
  };

  it('F-81 a key before a NUL byte is found; an oversize file is named as skipped and its path is judged', async () => {
    const dir = repo();
    put(dir, 'src/plain.env', `${KEY}\n`);
    put(dir, 'src/nul.env', `KEY=${KEY}\0binary tail\n`);
    put(dir, 'packages/contracts/big.json', `${'x'.repeat(8_000_100)}\n`);
    const diff = await unitDiffOf(dir, 'HEAD');
    if (!('value' in diff)) throw new Error('no diff');
    const got = escapesOf(diff.value, OWN, riskPathsOf);
    const seen = kinds(got).cat;
    expect(seen).toContain('secret:secret_key src/plain.env');
    expect(seen).toContain('secret:secret_key src/nul.env');
    expect(seen).toContain('scope:public-contract packages/contracts/big.json');
    expect(got.skipped).toBe(1);
    expect(parseDiff(diff.value).map((f) => f.path)).toContain('packages/contracts/big.json');
    // Запись о пропуске не ложится в строки файла: секрета в нём «нет» не по умолчанию, а по факту.
    expect(diff.value).toContain('agentdeck-skipped: larger than');
  }, 60_000);

  it('F-107 a tracked rewrite past the output limit does not blind the whole diff: the other files are read, the big one is named skipped', async () => {
    const dir = repo();
    const big = (c: string): string => `${`${c.repeat(99)}\n`.repeat(400_000)}`;
    put(dir, 'src/big.txt', big('a'));
    put(dir, 'src/spec.test.ts', "it('x', () => {});\n");
    const git = (...args: string[]) =>
      spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: dir });
    expect(git('add', '-A').status).toBe(0);
    expect(git('commit', '-q', '-m', 'base').status).toBe(0);
    // Переписан весь файл на 40 МБ: дифф «минус всё, плюс всё» (~80 МБ) не влезает в вывод вызова.
    put(dir, 'src/big.txt', big('b'));
    put(dir, 'src/spec.test.ts', "it.skip('x', () => {});\n");
    const diff = await unitDiffOf(dir, 'HEAD');
    if (!('value' in diff)) throw new Error(`diff unread: ${JSON.stringify(diff)}`);
    expect(parseDiff(diff.value).map((f) => f.path)).toEqual(
      expect.arrayContaining(['src/big.txt', 'src/spec.test.ts']),
    );
    expect(diff.value).toContain('+it.skip(');
    expect(diff.value).toContain('agentdeck-skipped: ');
    expect(escapesOf(diff.value, OWN, riskPathsOf).skipped).toBe(1);
  }, 120_000);

  it('F-81 a diff with no skipped file carries no skipped count', async () => {
    const dir = repo();
    put(dir, 'src/ok.ts', 'export const a = 1;\n');
    const diff = await unitDiffOf(dir, 'HEAD');
    if (!('value' in diff)) throw new Error('no diff');
    expect(escapesOf(diff.value, OWN, riskPathsOf).skipped).toBeUndefined();
  }, 60_000);
});
