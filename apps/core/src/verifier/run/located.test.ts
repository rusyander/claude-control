import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { locatedIn } from './located.ts';

/**
 * Файлы красного вывода без разбора тестов (go-m-01): настоящие хвосты `go vet` и `go test` из
 * прогона этапа 13 плюс по строке каждого другого средства — `tsc`, mypy, pyright, rustc, msbuild,
 * Python, javac. Корень «репо» условный, существует только то, что названо в `have`.
 */

const here = dirname(fileURLToPath(import.meta.url));
const fixture = (name: string): string => readFileSync(join(here, '__fixtures__', name), 'utf8');

const ROOT = process.platform === 'win32' ? 'C:\\repo' : '/repo';
const abs = (rel: string): string => join(ROOT, rel);
const fwd = (rel: string): string => abs(rel).replace(/\\/g, '/');
const having =
  (...rels: string[]) =>
  (path: string): boolean =>
    rels.some((r) => abs(r) === path);
const at = (cwd = ''): { root: string; cwd: string } => ({ root: ROOT, cwd });

describe('locatedIn: files named by error lines of a red log', () => {
  it('the real go vet log at cwd services/ledger names the caller from the module root, backslashes folded', () => {
    const got = locatedIn(
      fixture('go-m-01-vet.log'),
      at('services/ledger'),
      having('services/ledger/cmd/ledgerd/main.go'),
    );
    expect(got).toEqual(['services/ledger/cmd/ledgerd/main.go']);
  });

  it('the real go test log: the build error names the caller; package-relative names are not files of the cwd', () => {
    const got = locatedIn(
      fixture('go-m-01-test.log'),
      at('services/ledger'),
      having('services/ledger/cmd/ledgerd/main.go'),
    );
    expect(got).toEqual(['services/ledger/cmd/ledgerd/main.go']);
  });

  it('tsc plain and --pretty forms, msbuild, rustc arrow and eslint-unix name their files', () => {
    const log = [
      'packages/cli/src/use.ts(3,5): error TS2554: Expected 2 arguments, but got 1.',
      'packages/cli/src/pretty.ts:7:9 - error TS2322: Type string.',
      `${abs('src/Program.cs')}(12,5): error CS1002: ; expected [${abs('src/app.csproj')}]`,
      '  --> src/lib.rs:4:5',
      `${fwd('web/app.js')}:10:3: error  no-undef`,
    ].join('\n');
    expect(
      locatedIn(
        log,
        at(),
        having(
          'packages/cli/src/use.ts',
          'packages/cli/src/pretty.ts',
          'src/Program.cs',
          'src/lib.rs',
          'web/app.js',
        ),
      ),
    ).toEqual([
      'packages/cli/src/use.ts',
      'packages/cli/src/pretty.ts',
      'src/Program.cs',
      'src/lib.rs',
      'web/app.js',
    ]);
  });

  it('mypy lines without a column name their file', () => {
    expect(locatedIn('pkg/a.py:12: error: Incompatible types', at(), having('pkg/a.py'))).toEqual([
      'pkg/a.py',
    ]);
  });

  it('pyright and a Python traceback: the repo file stays, the library file outside the repo is dropped', () => {
    const log = [
      'Traceback (most recent call last):',
      '  File "/usr/lib/python3.12/site-packages/x/y.py", line 3, in run',
      `  File "${fwd('tools/report/run.py')}", line 8, in <module>`,
      `  ${fwd('tools/report/other.py')}:9:5 - error: Argument missing (reportCallIssue)`,
    ].join('\n');
    expect(locatedIn(log, at(), having('tools/report/run.py', 'tools/report/other.py'))).toEqual([
      'tools/report/run.py',
      'tools/report/other.py',
    ]);
  });

  it('javac through Maven names the source file', () => {
    const log = `[ERROR] ${fwd('svc/src/main/java/A.java')}:[12,5] error: cannot find symbol`;
    expect(locatedIn(log, at(), having('svc/src/main/java/A.java'))).toEqual([
      'svc/src/main/java/A.java',
    ]);
  });

  it('an absolute path outside the root (GOROOT) is dropped even when it exists', () => {
    const log =
      'C:\\Program Files\\Go\\src\\fmt\\print.go:12:3: boom\n/usr/local/go/src/fmt/print.go:12:3: boom';
    expect(locatedIn(log, at(), () => true)).toEqual([]);
  });

  it('a basename that does not exist from the cwd (handler_test.go:42) is not a file', () => {
    const log = '--- FAIL: TestNew (0.00s)\n    handler_test.go:42: want 1, got 2\n';
    expect(locatedIn(log, at('services/ledger'), () => false)).toEqual([]);
  });

  it('a path that climbs out of the root is dropped; repeats and ANSI colour are folded', () => {
    const log = [
      '../../outside.go:1:1: x',
      '\u001b[31ma/b.ts:1:2\u001b[0m error',
      'a/b.ts:9:9 error',
    ].join('\n');
    expect(locatedIn(log, at('a'), () => true)).toEqual(['a/a/b.ts']);
  });

  it('a log with no error lines names nothing', () => {
    expect(locatedIn('ok  \texample.com/x\t(cached)\nFAIL\n', at(), () => true)).toEqual([]);
  });

  it('at most 50 files are kept', () => {
    const log = Array.from({ length: 80 }, (_, i) => `f${i}.go:1:1: x`).join('\n');
    expect(locatedIn(log, at(), () => true)).toHaveLength(50);
  });
});
