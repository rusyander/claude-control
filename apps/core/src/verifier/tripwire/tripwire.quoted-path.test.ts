import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseDiff, escapesOf } from './tripwire.ts';
import { skippedFileDiff, newFileDiff } from './diff.ts';

/**
 * Растяжка и имена с TAB, кавычкой, обратной чертой, переводом строки: git берёт такое имя в
 * C-кавычки даже при `core.quotepath=false`, а область шага сверяется с сырым именем (`-z`).
 * Разобранный путь обязан равняться сырому имени, иначе пойманный секрет выпадает из области.
 */

const KEY = ['sk-ant-api03-', 'Zx9Qw8Er7Ty6Ui5Op4As3Df2'].join('');
const AWKWARD = ['src/conf\tig.ts', 'src/q"uote.ts', 'src/back\\slash.ts', 'src/new\nline.ts'];

describe('verifier/tripwire: C-quoted diff headers', () => {
  it('parseDiff returns the raw name for a quoted header', () => {
    const diff = [
      'diff --git "a/src/conf\\tig.ts" "b/src/conf\\tig.ts"',
      'new file mode 100644',
      '@@ -0,0 +1,1 @@',
      '+x',
      'diff --git "a/src/\\320\\277.ts" "b/src/\\320\\277.ts"',
      '@@ -1,1 +1,1 @@',
      '-a',
      '+b',
      'diff --git a/plain b.ts b/plain b.ts',
      '@@ -1,1 +1,1 @@',
      '-a',
      '+b',
      '',
    ].join('\n');
    expect(parseDiff(diff).map((f) => f.path)).toEqual([
      'src/conf\tig.ts',
      'src/п.ts',
      'plain b.ts',
    ]);
  });

  it('a rename target and a mixed quoted/plain header are decoded too', () => {
    const diff = [
      'diff --git a/old.ts "b/n\\tew.ts"',
      'similarity index 90%',
      'rename from old.ts',
      'rename to "n\\tew.ts"',
      '',
    ].join('\n');
    expect(parseDiff(diff).map((f) => f.path)).toEqual(['n\tew.ts']);
    expect(parseDiff('diff --git "a/x\\ty" b/x\ty\n').map((f) => f.path)).toEqual(['x\ty']);
  });

  it('the caught secret keeps the raw file name the hand-off scope compares with', () => {
    const diff = [
      'diff --git "a/src/conf\\tig.ts" "b/src/conf\\tig.ts"',
      'new file mode 100644',
      '@@ -0,0 +1,1 @@',
      `+const k = "${KEY}";`,
      '',
    ].join('\n');
    const found = escapesOf(diff, null, () => []);
    const scope = new Set(['src/conf\tig.ts']);
    expect(found.catastrophic.map((e) => e.file)).toEqual(['src/conf\tig.ts']);
    expect(found.catastrophic.filter((e) => scope.has(e.file))).toHaveLength(1);
  });

  it('our own headers for new and skipped files are quoted the way git does, so they parse back', () => {
    for (const name of AWKWARD) {
      const fresh = parseDiff(newFileDiff(name, `const k = "${KEY}";\n`));
      expect(fresh.map((f) => f.path)).toEqual([name]);
      expect(fresh[0]!.added).toEqual([`const k = "${KEY}";`]);
      expect(parseDiff(skippedFileDiff(name, 'unreadable')).map((f) => f.path)).toEqual([name]);
    }
  });

  it('real git: a tracked name with a TAB comes back raw from `git diff`', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tw-quoted-'));
    try {
      const g = (...a: string[]): string => {
        const r = spawnSync('git', ['-C', dir, ...a], { encoding: 'utf8' });
        if (r.status !== 0) throw new Error(`git ${a.join(' ')}: ${r.stderr}`);
        return r.stdout;
      };
      g('init', '-q');
      g('config', 'user.email', 'p@x');
      g('config', 'user.name', 'p');
      g('config', 'core.protectNTFS', 'false');
      writeFileSync(join(dir, 'a.txt'), 'x\n');
      g('add', 'a.txt');
      g('commit', '-qm', 'base');
      const base = g('rev-parse', 'HEAD').trim();
      writeFileSync(join(dir, 'blob'), `const k = "${KEY}";\n`);
      const blob = g('hash-object', '-w', 'blob').trim();
      g('update-index', '--add', '--cacheinfo', `100644,${blob},src/conf\tig.ts`);
      g('update-index', '--add', '--cacheinfo', `100644,${blob},src/plain.ts`);
      g('commit', '-qm', 'delegate');
      const diff = g(
        '-c',
        'core.quotepath=false',
        'diff',
        '--no-color',
        '--no-renames',
        '--no-ext-diff',
        base,
        'HEAD',
        '--',
      );
      const scope = new Set(
        g('diff', '--name-only', '--no-renames', '-z', base, 'HEAD').split('\0').filter(Boolean),
      );
      const kept = escapesOf(diff, null, () => []).catastrophic.filter((e) => scope.has(e.file));
      expect(kept.map((e) => e.file).sort()).toEqual(['src/conf\tig.ts', 'src/plain.ts']);
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
    }
  });
});
