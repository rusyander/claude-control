import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { tempDir } from '../../journal/__fixtures__/journal-harness.ts';

/**
 * F-45, F-46: маски единицы в откате сверяются с регистром так же, как суд владения хоста
 * (`OWNERSHIP_FOLD_CASE`). Флаг подменяется на границе, поэтому обе ветки идут на любом хосте.
 */

const fold = vi.hoisted(() => ({ value: true }));

vi.mock('../../conductor/gates/index.ts', async (original) => {
  const real = await original<typeof import('../../conductor/gates/index.ts')>();
  return {
    ...real,
    get OWNERSHIP_FOLD_CASE(): boolean {
      return fold.value;
    },
  };
});

const { discardHandOffDraft } = await import('./delegation-draft.ts');

const git = (dir: string, ...args: string[]): string =>
  execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' }).trim();

function commitAll(dir: string, files: Record<string, string>): string {
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), content);
  }
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'add', '-A');
  git(dir, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '-m', 'base');
  return git(dir, 'rev-parse', 'HEAD');
}

describe('F-45: a unit mask in another case still owns the file (no base)', () => {
  const scope = { paths: ['src/piece.ts'], unitOwned: ['SRC/**'] };

  it('case-folding host: the parent edit inside the unit stays', async () => {
    fold.value = true;
    const dir = tempDir('draft-fold-parent-');
    const ref = commitAll(dir, { 'src/piece.ts': 'p1\n', 'src/other.ts': 'o1\n' });
    writeFileSync(join(dir, 'src/other.ts'), 'o-parent\n');
    await discardHandOffDraft(dir, ref, scope);
    expect(readFileSync(join(dir, 'src/other.ts'), 'utf8')).toBe('o-parent\n');
  });

  it('case-sensitive host: SRC/** does not own src/other.ts, so it goes back', async () => {
    fold.value = false;
    const dir = tempDir('draft-nofold-parent-');
    const ref = commitAll(dir, { 'src/piece.ts': 'p1\n', 'src/other.ts': 'o1\n' });
    writeFileSync(join(dir, 'src/other.ts'), 'o-parent\n');
    await discardHandOffDraft(dir, ref, scope);
    expect(readFileSync(join(dir, 'src/other.ts'), 'utf8')).toBe('o1\n');
  });
});

describe('F-46: a new directory in another case than the mask is the unit on a folding host', () => {
  const scope = { paths: ['lib/piece.ts'], unitOwned: ['lib/**', 'new/**'] };
  const make = () => {
    const dir = tempDir('draft-fold-new-');
    const ref = commitAll(dir, { 'lib/piece.ts': 'p1\n' });
    mkdirSync(join(dir, 'NEW'), { recursive: true });
    writeFileSync(join(dir, 'NEW/a.ts'), 'n\n');
    return { dir, ref };
  };

  it('case-folding host: NEW/a.ts is inside new/** and is kept', async () => {
    fold.value = true;
    const { dir, ref } = make();
    await discardHandOffDraft(dir, ref, scope);
    expect(existsSync(join(dir, 'NEW/a.ts'))).toBe(true);
  });

  it('case-sensitive host: NEW/a.ts is outside the unit and is removed', async () => {
    fold.value = false;
    const { dir, ref } = make();
    await discardHandOffDraft(dir, ref, scope);
    expect(existsSync(join(dir, 'NEW/a.ts'))).toBe(false);
  });
});
