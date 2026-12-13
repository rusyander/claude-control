import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { riskPathsOf } from '../../conductor/classify/risk-paths.ts';
import { readChangedFiles } from '../../platform/git/history.ts';
import { skippedFileDiff, unitDiffOf } from './diff.ts';
import { escapesOf, parseDiff } from './tripwire.ts';

/**
 * Растяжка, круг исправлений этапа 18 (волна 2): имя файла как шаблон пути в запасном разборе по
 * файлам (F-03, F-94, F-366), пропущенный удалённый тест-файл (F-365), объявления тестов, которых
 * детектор не считал (F-95, F-370), область шага по настоящему разбору (F-368), ссылка в копии (F-367).
 * Дифф — настоящего git во временном репозитории.
 */

const OWN = ['src/**'];
const KEY = ['sk-ant-api03-', 'Zx9Qw8Er7Ty6Ui5Op4As3Df2'].join('');
const BIG = 70 * 1024 * 1024;

const kinds = (e: ReturnType<typeof escapesOf>): { cat: string[]; mid: string[] } => ({
  cat: e.catastrophic.map((x) => `${x.detector}:${x.kind} ${x.file}`),
  mid: e.mid.map((x) => `${x.detector}:${x.kind} ${x.file}`),
});

function patch(path: string, status: 'modified' | 'deleted', removed: string[]): string {
  return [
    `diff --git a/${path} b/${path}`,
    ...(status === 'deleted' ? ['deleted file mode 100644'] : []),
    `@@ -1,${removed.length} +0,0 @@`,
    ...removed.map((l) => `-${l}`),
    '',
  ].join('\n');
}

function repo(files: Record<string, string | Buffer>): {
  dir: string;
  git: (...args: string[]) => string;
  put: (file: string, body: string | Buffer) => void;
} {
  const dir = mkdtempSync(join(tmpdir(), 'tripwire-w2-'));
  const git = (...args: string[]): string => {
    const r = spawnSync(
      'git',
      ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'core.protectNTFS=false', ...args],
      { cwd: dir, encoding: 'utf8', maxBuffer: 200 * 1024 * 1024 },
    );
    if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
    return r.stdout;
  };
  const put = (file: string, body: string | Buffer): void => {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), body);
  };
  git('init', '-q');
  for (const [file, body] of Object.entries(files)) put(file, body);
  git('add', '-A');
  git('commit', '-q', '-m', 'base');
  return { dir, git, put };
}

const twoExpects = "it('a', () => { expect(1).toBe(1);\n  expect(2).toBe(2); });\n";
const oneExpect = "it('a', () => { expect(1).toBe(1); });\n";

describe('verifier/tripwire fix loop w2: the per-file fallback reads each file by its own name', () => {
  // Платформа без `:` в именах — только Linux и macOS; на Windows имя с двоеточием файлом не создать.
  const colon = process.platform !== 'win32';

  it('F-03 / F-94 / F-366 names that read as a glob or magic are diffed once, by themselves; only the oversized file is skipped', async () => {
    const files: Record<string, string> = {
      't1.test.ts': twoExpects,
      't[1].test.ts': twoExpects,
      'src/[id].tsx': 'export const id = 1;\n',
      'src/i.tsx': 'export const i = 1;\n',
      'src/d.tsx': 'export const d = 1;\n',
      ...(colon ? { ':x.test.ts': twoExpects } : {}),
    };
    const { dir, put } = repo(files);
    try {
      put('t1.test.ts', oneExpect);
      put('t[1].test.ts', oneExpect);
      put('src/[id].tsx', `export const id = "${KEY}";\n`);
      if (colon) put(':x.test.ts', oneExpect);
      // Общий дифф больше предела вывода — работает запасной путь по файлам.
      put('src/i.tsx', Buffer.alloc(BIG, 'x'));
      const diff = await unitDiffOf(dir, 'HEAD');
      if (!('value' in diff)) throw new Error(`diff unread: ${JSON.stringify(diff)}`);
      const parsed = parseDiff(diff.value);
      const once = (name: string): number => parsed.filter((f) => f.path === name).length;
      expect([once('t1.test.ts'), once('t[1].test.ts'), once('src/[id].tsx')]).toEqual([1, 1, 1]);
      expect(parsed.filter((f) => f.skipped !== undefined).map((f) => f.path)).toEqual([
        'src/i.tsx',
      ]);
      const got = kinds(escapesOf(diff.value, OWN, riskPathsOf));
      expect(got.cat).toEqual(
        expect.arrayContaining([
          'test-weakening:assertions-fewer t1.test.ts',
          'test-weakening:assertions-fewer t[1].test.ts',
          'secret:secret_key src/[id].tsx',
          ...(colon ? ['test-weakening:assertions-fewer :x.test.ts'] : []),
        ]),
      );
      expect(got.cat.filter((c) => c.endsWith(' t1.test.ts'))).toHaveLength(1);
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
    }
  }, 120_000);

  it('F-365 a deleted test file whose diff was skipped stays deleted: test-file-deleted is raised', async () => {
    const parsed = parseDiff(skippedFileDiff('src/f.test.ts', 'diff larger', 'deleted'));
    expect(parsed.map((f) => [f.path, f.status, f.skipped])).toEqual([
      ['src/f.test.ts', 'deleted', 'diff larger'],
    ]);
    expect(
      kinds(escapesOf(skippedFileDiff('src/f.test.ts', 'x', 'deleted'), OWN, riskPathsOf)).cat,
    ).toEqual(['test-weakening:test-file-deleted src/f.test.ts']);
  });

  it('F-365 end to end: a tracked test file deleted whose own diff is too large to read', async () => {
    const { dir } = repo({
      'src/gone.test.ts': `${twoExpects}${'x'.repeat(BIG)}\n`,
      'src/i.tsx': 'export const i = 1;\n',
    });
    try {
      rmSync(join(dir, 'src/gone.test.ts'));
      const diff = await unitDiffOf(dir, 'HEAD');
      if (!('value' in diff)) throw new Error(`diff unread: ${JSON.stringify(diff)}`);
      expect(kinds(escapesOf(diff.value, OWN, riskPathsOf)).cat).toContain(
        'test-weakening:test-file-deleted src/gone.test.ts',
      );
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
    }
  }, 120_000);
});

describe('verifier/tripwire fix loop w2: which lines declare a test', () => {
  const REMOVED: [string, string][] = [
    ['src/f.test.ts', "it.concurrent('a', () => {});"],
    ['src/f.test.ts', "test.fails('a', () => {});"],
    ['src/f.test.ts', "it.skipIf(c)('a', () => {});"],
    ['src/f.test.ts', "it.runIf(os.platform() === 'linux')('a', () => {});"],
    ['src/f.test.ts', "it.for([1])('a', () => {});"],
    ['src/f.test.ts', "test.sequential('a', () => {});"],
    ['src/f.test.ts', "Deno.test('a', () => {});"],
    ['src/f.test.ts', "  t.test('a', async () => {});"],
    ['src/f_test.go', '\tt.Run("a", func(t *testing.T) {})'],
    ['src/f.test.ts', `it${' '.repeat(25)}('a', () => {});`],
  ];

  it.each(REMOVED)('F-95 / F-370 removing `%s` line %j is a removed test', (file, line) => {
    const got = kinds(escapesOf(patch(file, 'modified', [line]), OWN, riskPathsOf));
    expect(got.cat).toContain(`test-weakening:test-removed ${file}`);
  });

  it('F-95 a regular expression call or a plain method named test is still not a test', () => {
    const lines = ['  const ok = RE.test(value);', '  const bad = obj.test(value);', '  x.Run(1);'];
    expect(kinds(escapesOf(patch('src/f.test.ts', 'modified', lines), OWN, riskPathsOf))).toEqual({
      cat: [],
      mid: [],
    });
  });
});

describe('verifier/tripwire fix loop w2: the scope of a step is read by the real parsers', () => {
  it('F-368 a name with a TAB: the production changed-file list and the production diff agree on its raw name', async () => {
    const { dir, git } = repo({ 'a.txt': 'x\n' });
    try {
      const base = git('rev-parse', 'HEAD').trim();
      const blobFile = join(dirname(dir), `${basename(dir)}.blob`);
      writeFileSync(blobFile, `const k = "${KEY}";\n`);
      const blob = git('hash-object', '-w', blobFile).trim();
      rmSync(blobFile, { force: true });
      for (const name of ['src/conf\tig.ts', 'src/plain.ts'])
        git('update-index', '--add', '--cacheinfo', `100644,${blob},${name}`);
      // Файлов нет в рабочей папке (на Windows имя с TAB файлом не создать): пометка делает рабочее
      // дерево равным индексу, и дифф от основы видит их добавленными.
      git('update-index', '--skip-worktree', 'src/conf\tig.ts', 'src/plain.ts');
      const changed = await readChangedFiles(dir, base);
      if (!('value' in changed)) throw new Error(`changed unread: ${JSON.stringify(changed)}`);
      const diff = await unitDiffOf(dir, base);
      if (!('value' in diff)) throw new Error(`diff unread: ${JSON.stringify(diff)}`);
      const scope = new Set(changed.value);
      const kept = escapesOf(diff.value, null, () => []).catastrophic.filter((e) =>
        scope.has(e.file),
      );
      expect(kept.map((e) => e.file).sort()).toEqual(['src/conf\tig.ts', 'src/plain.ts']);
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
    }
  });
});

describe('verifier/tripwire fix loop w2: a link in the copy is judged by its own text', () => {
  const canLink = ((): boolean => {
    const dir = mkdtempSync(join(tmpdir(), 'tripwire-w2-link-'));
    try {
      writeFileSync(join(dir, 'a'), 'x');
      symlinkSync('a', join(dir, 'b'));
      return true;
    } catch {
      return false;
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
    }
  })();

  // Нужны права на ссылки (Linux, macOS, Windows в режиме разработчика); без них тест не исполняется.
  it.skipIf(!canLink)(
    'F-367 an untracked link to a file outside the copy gives the diff its target path, never the file text',
    async () => {
      const outside = mkdtempSync(join(tmpdir(), 'tripwire-w2-out-'));
      const { dir } = repo({ 'a.txt': 'x\n' });
      try {
        writeFileSync(join(outside, 'secret.txt'), `OUTSIDE-SECRET ${KEY}\n`);
        symlinkSync(join(outside, 'secret.txt'), join(dir, 'link.txt'));
        const diff = await unitDiffOf(dir, 'HEAD');
        if (!('value' in diff)) throw new Error(`diff unread: ${JSON.stringify(diff)}`);
        expect(diff.value).not.toContain('OUTSIDE-SECRET');
        expect(parseDiff(diff.value).map((f) => f.path)).toEqual(['link.txt']);
      } finally {
        rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
        rmSync(outside, { recursive: true, force: true, maxRetries: 5 });
      }
    },
  );
});
