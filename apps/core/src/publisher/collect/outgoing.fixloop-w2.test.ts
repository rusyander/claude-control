import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { scanOutgoing } from '@agentdeck/sieves';
import { afterAll, describe, expect, it } from 'vitest';
import { collectOutgoing, parseDiffLines } from './outgoing.ts';

/**
 * Круг исправлений этапа 18 (волна 2): имя файла с пробелом в заголовке диффа (F-84), строки
 * `-- …` и `++ …` внутри куска (F-155), имя как шаблон пути (`[id].tsx`) в вызовах git исходящего.
 * Настоящий git временного репозитория; имена с кавычкой заведены через индекс (на Windows их
 * файлом не создать).
 */

const root = mkdtempSync(join(tmpdir(), 'agentdeck-core-outgoing-w2-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const ID = ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false'];
const g = (...args: string[]): string =>
  execFileSync('git', [...ID, ...args], { cwd: root, encoding: 'utf8' }).trim();
const blobOf = (text: string): string =>
  execFileSync('git', ['hash-object', '-w', '--stdin'], {
    cwd: root,
    encoding: 'utf8',
    input: text,
  }).trim();
const put = (file: string, body: string): void => {
  mkdirSync(dirname(join(root, file)), { recursive: true });
  writeFileSync(join(root, file), body);
};
const index = (file: string, text: string): void => {
  g(
    '-c',
    'core.protectNTFS=false',
    'update-index',
    '--add',
    '--cacheinfo',
    `100644,${blobOf(text)},${file}`,
  );
};

const QUOTED = ['q"x y.ts', 'q"x.ts'];

execFileSync('git', ['init', '-q', '-b', 'main', root]);
put('plain.ts', 'export const a = 1;\n');
put('my file.ts', 'export const a = 1;\n');
put('my spec.test.ts', "it('a', () => {});\n");
put('db/up.sql', '-- note\nselect 1;\n');
put('src/[id].tsx', 'export const id = 1;\n');
put('src/i.tsx', 'export const i = 1;\n');
g('add', '-A');
for (const name of QUOTED) index(name, 'export const a = 1;\n');
g('commit', '-qm', 'base');
const base = g('rev-parse', 'HEAD');
for (const file of ['plain.ts', 'my file.ts']) put(file, 'export const a = 1;\ndebugger;\n');
put('my spec.test.ts', "it.only('a', () => {});\n");
put('db/up.sql', '++ x\nselect 1;\n');
put('src/[id].tsx', 'export const id = 2;\n');
put('src/i.tsx', 'export const i = 2;\n');
g('add', 'plain.ts', 'my file.ts', 'my spec.test.ts', 'db/up.sql', 'src/[id].tsx', 'src/i.tsx');
for (const name of QUOTED) index(name, 'export const a = 1;\ndebugger;\n');
g('commit', '-qm', 'head');
const head = g('rev-parse', 'HEAD');

describe('publisher collect outgoing, fix loop w2', () => {
  it('F-84 a name with a space (plain or quoted) keeps its own path: the additions use the name from `changed`', async () => {
    const got = await collectOutgoing(root, base, head, []);
    if (!('value' in got)) throw new Error(`outgoing unreadable: ${JSON.stringify(got)}`);
    const v = got.value;
    const debug = v.additions.filter((l) => l.text === 'debugger;').map((l) => l.path);
    expect(debug.sort()).toEqual(['my file.ts', 'plain.ts', 'q"x y.ts', 'q"x.ts']);
    for (const path of debug) expect(v.changed).toContain(path);
    const found = scanOutgoing(v)
      .filter((f) => f.sieve === 'debug-leftover')
      .map((f) => f.file)
      .sort();
    expect(found).toEqual(['my file.ts', 'my spec.test.ts', 'plain.ts', 'q"x y.ts', 'q"x.ts']);
  });

  it('F-155 a removed `-- note` and an added `++ x` inside a hunk are lines of the file, not headers', async () => {
    const got = await collectOutgoing(root, base, head, []);
    if (!('value' in got)) throw new Error(`outgoing unreadable: ${JSON.stringify(got)}`);
    expect(got.value.removals).toContainEqual({ path: 'db/up.sql', text: '-- note' });
    expect(got.value.additions).toContainEqual({ path: 'db/up.sql', text: '++ x' });
    // Разбор текста: строки `---`/`+++` внутри куска не меняют файл; следующий `diff --git` его меняет.
    const parsed = parseDiffLines(
      [
        'diff --git a/a.sql b/a.sql',
        '--- a/a.sql',
        '+++ b/a.sql',
        '@@ -1 +1 @@',
        '--- note',
        '+++ x',
        'diff --git a/b.sql b/b.sql',
        '--- a/b.sql',
        '+++ b/b.sql',
        '@@ -1 +1 @@',
        '-old',
        '+new',
        '',
      ].join('\n'),
    );
    expect(parsed.removals).toEqual([
      { path: 'a.sql', text: '-- note' },
      { path: 'b.sql', text: 'old' },
    ]);
    expect(parsed.additions).toEqual([
      { path: 'a.sql', text: '++ x' },
      { path: 'b.sql', text: 'new' },
    ]);
  });

  it('F-84 headers of a name with a space: the trailing TAB git adds is not part of the name', () => {
    const parsed = parseDiffLines(
      [
        'diff --git a/my file.ts b/my file.ts',
        '--- a/my file.ts\t',
        '+++ b/my file.ts\t',
        '@@ -0,0 +1 @@',
        '+one',
        'diff --git "a/q\\"x y.ts" "b/q\\"x y.ts"',
        '--- "a/q\\"x y.ts"\t',
        '+++ "b/q\\"x y.ts"\t',
        '@@ -0,0 +1 @@',
        '+two',
        'diff --git a/gone.ts b/gone.ts',
        'deleted file mode 100644',
        '--- a/gone.ts',
        '+++ /dev/null',
        '@@ -1 +0,0 @@',
        '-three',
        '',
      ].join('\n'),
    );
    expect(parsed.additions).toEqual([
      { path: 'my file.ts', text: 'one' },
      { path: 'q"x y.ts', text: 'two' },
    ]);
    expect(parsed.removals).toEqual([{ path: 'gone.ts', text: 'three' }]);
  });

  it('F-03 added files named like a glob are sized and checked by their own name', async () => {
    // `src/[id].tsx` как шаблон совпал бы с `src/i.tsx` и `src/d.tsx`: размер и игнор — по своему имени.
    const dir = mkdtempSync(join(tmpdir(), 'agentdeck-core-outgoing-w2b-'));
    try {
      const run = (...args: string[]): string =>
        execFileSync('git', [...ID, ...args], { cwd: dir, encoding: 'utf8' }).trim();
      execFileSync('git', ['init', '-q', '-b', 'main', dir]);
      writeFileSync(join(dir, 'a.txt'), 'a\n');
      run('add', '-A');
      run('commit', '-qm', 'base');
      const first = run('rev-parse', 'HEAD');
      mkdirSync(join(dir, 'src'));
      writeFileSync(join(dir, 'src', 'i.tsx'), '1\n');
      writeFileSync(join(dir, 'src', '[id].tsx'), '123456789\n');
      run('add', '-A');
      run('commit', '-qm', 'head');
      const got = await collectOutgoing(dir, first, run('rev-parse', 'HEAD'), []);
      if (!('value' in got)) throw new Error(`outgoing unreadable: ${JSON.stringify(got)}`);
      expect(got.value.sizes).toEqual({ 'src/[id].tsx': 10, 'src/i.tsx': 2 });
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
    }
  });
});
