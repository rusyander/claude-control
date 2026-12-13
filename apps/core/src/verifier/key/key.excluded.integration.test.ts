import {
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  statSync,
  truncateSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Fact } from '@agentdeck/contracts/core/facts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { checkIgnored, modifiedAtSync, treeRows } from '../../platform/git.ts';
import { runTool } from '../../platform/run-tool.ts';
import { fixtureEntry, fixtureRegistry } from '../__fixtures__/registry.ts';
import { envDigester, namedPaths, readKey, type KeyReadInput } from './index.ts';

/**
 * ts-l-03 D7 на настоящем git: модель дописала `.agent/` в `.git/info/exclude`, `eslint .` упал
 * на файле оттуда, а ключ `js:lint@.` файла не видел — удаление файла ключ не сдвигало, красный
 * повторялся. (a) Файлы, спрятанные только локальными исключениями (info/exclude,
 * `core.excludesFile`), — в дереве ключа; `.gitignore` по-прежнему в силе, настоящий индекс не
 * тронут. (b) Чтения свежести записей: какие названные красным пути git прячет и когда их
 * меняли (дорогу целиком проверяет `bootstrap/verifier-wiring/queue.fresh.integration.test.ts`).
 *
 * @covers platform/git/tree.ts
 * @covers platform/git/ignored.ts
 * @covers verifier/key/read.ts
 */

let root: string;
let n = 0;

async function git(cwd: string, ...args: string[]): Promise<string> {
  const run = await runTool('git', ['-C', cwd, ...args], { timeoutMs: 30_000 });
  if (!run.ok) throw new Error(`git ${args.join(' ')}: ${run.reason}`);
  return run.stdout;
}

function put(repo: string, rel: string, text: string): void {
  mkdirSync(join(repo, rel, '..'), { recursive: true });
  writeFileSync(join(repo, rel), text);
}

async function repo(): Promise<string> {
  n += 1;
  const dir = join(root, `repo-${n}`);
  mkdirSync(dir);
  await git(dir, 'init', '-q', '-b', 'main');
  await git(dir, 'config', 'user.email', 't@example.com');
  await git(dir, 'config', 'user.name', 't');
  await git(dir, 'config', 'core.autocrlf', 'false');
  // Глобальный excludesFile машины не должен влиять на тест: свой пустой.
  put(dir, '../excludes-none', '');
  await git(dir, 'config', 'core.excludesFile', join(root, 'excludes-none'));
  put(dir, 'apps/app/main.ts', 'export const app = 1;\n');
  put(dir, '.gitignore', 'dist/\n');
  await git(dir, 'add', '-A');
  await git(dir, 'commit', '-q', '-m', 'one');
  return dir;
}

const input = (dir: string): KeyReadInput => ({
  repo: dir,
  entry: fixtureEntry(),
  registry: fixtureRegistry(),
  unit: '.',
  selection: [],
  rev: 'worktree',
  baseRev: null,
  tools: { node: 'v22' },
  env: {},
  envDigest: envDigester(Buffer.alloc(32, 7)),
});

async function keyOf(dir: string): Promise<string> {
  const fact = await readKey(input(dir));
  if (!('value' in fact)) throw new Error(JSON.stringify(fact));
  return fact.value.key;
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'core-key-excl-'));
});
afterAll(() => {
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

/** Сколько файлов — столько и пишется в `.agent/bulk/`, спрятанных от git только `info/exclude`. */
function bulk(dir: string, count: number): void {
  put(dir, '.git/info/exclude', '.agent/\n');
  mkdirSync(join(dir, '.agent', 'bulk'), { recursive: true });
  for (let i = 0; i < count; i += 1) writeFileSync(join(dir, '.agent', 'bulk', `f${i}.txt`), 'x');
}

const reasonOf = (fact: Fact<unknown>): string =>
  'unknown' in fact ? fact.unknown : `not unknown: ${JSON.stringify(fact).slice(0, 80)}`;

describe('verifier/key: the locally-excluded ceiling, N and N+1 (F-18)', () => {
  it('2000 hidden files still give a key and a tree; 2001 give neither, and the tree without them is unaffected', async () => {
    const at = await repo();
    bulk(at, 2000);
    expect('value' in (await treeRows(at, 'worktree', {}, true))).toBe(true);
    expect('value' in (await readKey(input(at)))).toBe(true);

    const over = await repo();
    bulk(over, 2001);
    const rows = await treeRows(over, 'worktree', {}, true);
    expect(reasonOf(rows)).toMatch(/locally excluded files: 2001 > 2000/);
    expect(reasonOf(await readKey(input(over)))).toMatch(
      /key: .*locally excluded files: 2001 > 2000/,
    );
    // Без `checkReads` (дифф единицы, сверка сборки) потолок не действует.
    expect('value' in (await treeRows(over, 'worktree', {}, false))).toBe(true);
  }, 120_000);

  it('the byte ceiling is exactly 256 MiB: a hidden file of that size gives a key, one byte more gives none', async () => {
    const limit = 256 * 1024 * 1024;
    const at = await repo();
    put(at, '.git/info/exclude', '.agent/\n');
    mkdirSync(join(at, '.agent'), { recursive: true });
    writeFileSync(join(at, '.agent', 'big.bin'), '');
    truncateSync(join(at, '.agent', 'big.bin'), limit);
    expect('value' in (await readKey(input(at)))).toBe(true);

    const over = await repo();
    put(over, '.git/info/exclude', '.agent/\n');
    mkdirSync(join(over, '.agent'), { recursive: true });
    writeFileSync(join(over, '.agent', 'big.bin'), '');
    truncateSync(join(over, '.agent', 'big.bin'), limit + 1);
    expect(reasonOf(await readKey(input(over)))).toMatch(
      new RegExp(`locally excluded bytes: ${limit + 1} > ${limit}`),
    );
  }, 180_000);

  it('F-62: a ceiling hit is an answer, not a failed index copy: the listing runs once, not twice', async () => {
    const dir = await repo();
    bulk(dir, 2001);
    let listings = 0;
    const counting: typeof runTool = (tool, args, options) => {
      if (args.includes('--others')) listings += 1;
      return runTool(tool, args, options);
    };
    const rows = await treeRows(dir, 'worktree', { run: counting }, true);
    expect(reasonOf(rows)).toMatch(/locally excluded files/);
    expect(listings).toBe(1);
  }, 120_000);
});

describe('verifier/key: dependencies hidden only by the global excludesFile (F-20)', () => {
  it('a node_modules folder past the ceiling no longer takes the key away; its edits stay out of the key, a .agent file still counts', async () => {
    const dir = await repo();
    put(dir, '../global-nm', 'node_modules/\n');
    await git(dir, 'config', 'core.excludesFile', join(root, 'global-nm'));
    mkdirSync(join(dir, 'node_modules', 'pkg'), { recursive: true });
    for (let i = 0; i < 2001; i += 1)
      writeFileSync(join(dir, 'node_modules', 'pkg', `f${i}.js`), 'x');
    const clean = await keyOf(dir);
    writeFileSync(join(dir, 'node_modules', 'pkg', 'f0.js'), 'edited');
    expect(await keyOf(dir)).toBe(clean);
    put(dir, '.git/info/exclude', '.agent/\n');
    put(dir, '.agent/note.ts', 'one\n');
    const withAgent = await keyOf(dir);
    expect(withAgent).not.toBe(clean);
    put(dir, '.agent/note.ts', 'two\n');
    expect(await keyOf(dir)).not.toBe(withAgent);
  }, 120_000);
});

describe('verifier/key: the key does not write hidden file contents into the repository (F-19)', () => {
  it('a file hidden only by the global excludesFile gets no blob in .git/objects when the key reads the tree', async () => {
    const dir = await repo();
    put(dir, '../global-env', '.env\n');
    await git(dir, 'config', 'core.excludesFile', join(root, 'global-env'));
    put(dir, '.env', `TOKEN=${'s3cret'.repeat(5)}\n`);
    const oid = (await git(dir, 'hash-object', '.env')).trim();
    const stored = async (): Promise<boolean> =>
      git(dir, 'cat-file', '-e', oid).then(
        () => true,
        () => false,
      );
    expect(await stored()).toBe(false);
    const withEnv = await keyOf(dir);
    expect(await stored()).toBe(false);
    // Файл при этом в ключе: правка сдвигает его.
    put(dir, '.env', 'TOKEN=other\n');
    expect(await keyOf(dir)).not.toBe(withEnv);
    expect(await git(dir, 'diff', '--cached', '--name-only')).toBe('');
  }, 120_000);
});

describe('verifier/key: files hidden from git that the whole-repo check still reads (ts-l-03 D7)', () => {
  it('(a) an info/exclude file is in the worktree key: its edit and its removal move the key; the real index stays untouched', async () => {
    const dir = await repo();
    const clean = await keyOf(dir);
    put(dir, '.git/info/exclude', '.agent/\n');
    put(dir, '.agent/tmp/core-archive-mutants.mjs', 'undefinedThing();\n');
    const red = await keyOf(dir);
    expect(red).not.toBe(clean);
    // Только дерево ключа несёт файл: дифф единицы и сверка сборки коммитов его не видят.
    const paths = async (checkReads: boolean): Promise<string[]> => {
      const rows = await treeRows(dir, 'worktree', {}, checkReads);
      if (!('value' in rows)) throw new Error(JSON.stringify(rows));
      return rows.value.map((r) => r.path);
    };
    expect(await paths(true)).toContain('.agent/tmp/core-archive-mutants.mjs');
    expect(await paths(false)).not.toContain('.agent/tmp/core-archive-mutants.mjs');
    put(dir, '.agent/tmp/core-archive-mutants.mjs', 'export {};\n');
    const edited = await keyOf(dir);
    expect(edited).not.toBe(red);
    // Путь fix r1: файл убран из копии — ключ сдвинулся, красный больше не отвечает.
    renameSync(join(dir, '.agent/tmp/core-archive-mutants.mjs'), join(root, `moved-${n}.mjs`));
    expect(await keyOf(dir)).toBe(clean);
    // Снимок во временном индексе: настоящий индекс не получил ни одного файла.
    expect(await git(dir, 'diff', '--cached', '--name-only')).toBe('');
    expect(await git(dir, 'ls-files', '.agent')).toBe('');
  });

  it('(a) a core.excludesFile entry counts the same; a .gitignore entry stays out of the tree', async () => {
    const dir = await repo();
    const clean = await keyOf(dir);
    put(dir, 'dist/out.js', 'generated();\n');
    expect(await keyOf(dir)).toBe(clean);
    put(dir, '../global-excludes', 'scratch/\n');
    await git(dir, 'config', 'core.excludesFile', join(root, 'global-excludes'));
    put(dir, 'scratch/note.ts', 'const x = ;\n');
    const withScratch = await keyOf(dir);
    expect(withScratch).not.toBe(clean);
    put(dir, 'scratch/note.ts', 'const x = 1;\n');
    expect(await keyOf(dir)).not.toBe(withScratch);
  });

  it('(b) the paths a red named that git hides are found on real git, present or removed; a deletion shows in its folder time', async () => {
    const dir = await repo();
    put(dir, 'dist/out.js', 'generated();\n');
    put(dir, '.git/info/exclude', '.agent/\n');
    const log = [
      `${join(dir, 'dist', 'out.js')}`,
      "  1:1  error  'generated' is not defined  no-undef",
      'apps/app/main.ts(1,1): error TS0000',
      '.agent/tmp/x.mjs:1:1 error',
      'dist/never/made.js: Cannot find module',
    ].join('\n');
    const named = namedPaths(log, dir, '');
    expect(named).toEqual([
      '.agent/tmp/x.mjs',
      'apps/app/main.ts',
      'dist/never/made.js',
      'dist/out.js',
    ]);
    // Отслеживаемый файл git не прячет; спрятанный — и тогда, когда его нет на диске.
    expect(await checkIgnored(dir, named)).toEqual({
      value: ['.agent/tmp/x.mjs', 'dist/never/made.js', 'dist/out.js'],
    });
    expect(await checkIgnored(dir, [])).toEqual({ value: [] });
    const before = modifiedAtSync(dir, 'dist/out.js');
    expect(before).toBe(statSync(join(dir, 'dist/out.js')).mtimeMs);
    // Удалённый файл — время его каталога: удаление сдвигает границу свежести.
    utimesSync(join(dir, 'dist'), new Date(1_000_000), new Date(1_000_000));
    rmSync(join(dir, 'dist/out.js'));
    const after = modifiedAtSync(dir, 'dist/out.js');
    expect(after).toBe(statSync(join(dir, 'dist')).mtimeMs);
    expect(after).toBeGreaterThan(1_000_000);
    expect(modifiedAtSync(dir, 'dist/never/made.js')).toBe(after);
  });
});
