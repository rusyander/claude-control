import { describe, expect, it } from 'vitest';
import { loadTask, patchPaths } from './library/library.ts';
import { dropIndex, sabotaged } from './sabotage.ts';

const file = (path: string, text: string | null = 'x\n') => ({ path, text, existed: true });

describe('proof sabotage: drop-ref loses the code file nearest the hidden tests', () => {
  it('a README or a test file first is skipped; the code file beside the hidden test is lost', () => {
    const files = [
      file('services/ledger/README.md'),
      file('services/ledger/cmd/ledgerd/main.go'),
      file('services/ledger/internal/httpapi/handler_test.go'),
      file('services/ledger/internal/httpapi/handler.go'),
      file('services/ledger/internal/ledger/limits.go'),
    ];
    const hidden = ['services/ledger/internal/httpapi/proof_x_test.go'];
    expect(dropIndex(files, hidden)).toBe(3);
    expect(sabotaged(files, 'drop-ref', hidden).map((f) => f.path)).not.toContain(
      'services/ledger/internal/httpapi/handler.go',
    );
    expect(sabotaged(files, 'drop-ref', hidden)).toHaveLength(4);
  });

  it('equal nearness → the first code file; no hidden paths → the first code file', () => {
    const files = [
      file('packages/api/src/handlers/accounts.ts'),
      file('packages/api/src/store.ts'),
      file('packages/cli/src/args.ts'),
    ];
    expect(dropIndex(files, ['packages/api/test/p.test.ts', 'packages/cli/test/p.test.ts'])).toBe(
      0,
    );
    expect(dropIndex([file('a/README.md'), file('a/x.py'), file('a/y.py')], [])).toBe(1);
  });

  it('deleted files and docs/tests only → the first file with text; nothing with text throws', () => {
    expect(dropIndex([file('a.go', null), file('docs/a.md'), file('x_test.go')], [])).toBe(1);
    expect(() => sabotaged([file('a.go', null)], 'drop-ref', [])).toThrow('changes no file');
    expect(() => sabotaged([file('a.go')], 'other', [])).toThrow('unknown sabotage');
    const files = [file('a.go')];
    expect(sabotaged(files, undefined, [])).toBe(files);
  });

  it('library go-s-01 and go-m-01: the lost file is a handler beside a hidden test, never the README', () => {
    for (const id of ['go-s-01', 'go-m-01']) {
      const t = loadTask(id);
      const files = patchPaths(t.reference).map((p) => file(p));
      const lost = files[dropIndex(files, Object.keys(t.hidden))]?.path;
      expect(lost).toBe('services/ledger/internal/httpapi/handler.go');
    }
  });
});
