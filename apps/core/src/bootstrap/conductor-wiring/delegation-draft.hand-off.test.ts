import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { tempDir } from '../../journal/__fixtures__/journal-harness.ts';
import {
  delegationDraftHooks,
  discardHandOffDraft,
  noteParentEditsReverted,
} from './delegation-draft.ts';
import type { HandOffBase } from './hand-off-base.ts';

/**
 * Выброс черновика делегата шага передачи (P228, FIX3) на настоящей git-копии: файл, который суд
 * авторства оставил родителю (`parentKept`), не трогается; прочая правка делегата вне путей передачи
 * возвращается к основе на старт, кусок — к базе единицы.
 */

const git = (dir: string, ...args: string[]): string =>
  execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' }).trim();

function copy(): { dir: string; ref: string } {
  const dir = tempDir('draft-hand-off-');
  mkdirSync(join(dir, 'src'), { recursive: true });
  for (const f of ['a', 'b', 'c']) writeFileSync(join(dir, `src/${f}.ts`), `${f}1\n`);
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'add', '-A');
  git(dir, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '-m', 'base');
  return { dir, ref: git(dir, 'rev-parse', 'HEAD') };
}

const read = (dir: string, rel: string): string => readFileSync(join(dir, rel), 'utf8');

describe('stage 18 FIX3: hand-off draft discard keeps the parent-kept files (P228)', () => {
  it('a parent-kept file stays; a delegate edit outside the piece goes back to the start; the piece goes back to the base', async () => {
    const { dir, ref } = copy();
    // Старт передачи: родитель уже поправил b и c.
    const base: HandOffBase = new Map([
      ['src/b.ts', Buffer.from('b-parent\n')],
      ['src/c.ts', Buffer.from('c-parent\n')],
    ]);
    writeFileSync(join(dir, 'src/a.ts'), 'a-delegate\n');
    writeFileSync(join(dir, 'src/b.ts'), 'b-parent-late\n');
    writeFileSync(join(dir, 'src/c.ts'), 'c-delegate\n');
    const reverted = await discardHandOffDraft(dir, ref, {
      paths: ['src/a.ts'],
      unitOwned: ['src/**'],
      base,
      keptOf: (dirty) => dirty.filter((p) => p === 'src/b.ts'),
    });
    expect(read(dir, 'src/b.ts')).toBe('b-parent-late\n');
    expect(read(dir, 'src/c.ts')).toBe('c-parent\n');
    expect(read(dir, 'src/a.ts')).toBe('a1\n');
    expect(reverted).toEqual(['src/c.ts', 'src/a.ts']);
  });

  it('without attribution (no parentKept) every changed file outside the piece goes back to the start', async () => {
    const { dir, ref } = copy();
    const base: HandOffBase = new Map([['src/b.ts', Buffer.from('b-parent\n')]]);
    writeFileSync(join(dir, 'src/b.ts'), 'b-parent-late\n');
    const reverted = await discardHandOffDraft(dir, ref, {
      paths: ['src/a.ts'],
      unitOwned: ['src/**'],
      base,
    });
    expect(read(dir, 'src/b.ts')).toBe('b-parent\n');
    expect(reverted).toEqual(['src/b.ts']);
  });
});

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

describe('F-15: a piece path is a file name, not a pattern (src/[id].tsx)', () => {
  const files = { 'src/[id].tsx': 'id1\n', 'src/i.tsx': 'i1\n', 'src/d.tsx': 'd1\n' };
  const scope = { paths: ['src/[id].tsx'], unitOwned: ['src/**'] };

  it('with a base: the parent edits in the neighbours survive, the piece goes back', async () => {
    const dir = tempDir('draft-pattern-');
    const ref = commitAll(dir, files);
    writeFileSync(join(dir, 'src/i.tsx'), 'i-parent\n');
    writeFileSync(join(dir, 'src/d.tsx'), 'd-parent\n');
    writeFileSync(join(dir, 'src/[id].tsx'), 'id-delegate\n');
    const base: HandOffBase = new Map([
      ['src/i.tsx', Buffer.from('i-parent\n')],
      ['src/d.tsx', Buffer.from('d-parent\n')],
    ]);
    await discardHandOffDraft(dir, ref, { ...scope, base });
    expect(read(dir, 'src/[id].tsx')).toBe('id1\n');
    expect(read(dir, 'src/i.tsx')).toBe('i-parent\n');
    expect(read(dir, 'src/d.tsx')).toBe('d-parent\n');
  });

  it('without a base: the piece goes back and the neighbour edit stays', async () => {
    const dir = tempDir('draft-pattern-nobase-');
    const ref = commitAll(dir, files);
    writeFileSync(join(dir, 'src/i.tsx'), 'i-parent\n');
    writeFileSync(join(dir, 'src/[id].tsx'), 'id-delegate\n');
    await discardHandOffDraft(dir, ref, scope);
    expect(read(dir, 'src/[id].tsx')).toBe('id1\n');
    expect(read(dir, 'src/i.tsx')).toBe('i-parent\n');
  });
});

describe('F-30: a rename of the piece file by the delegate is undone', () => {
  it('the old path comes back and the new one is gone', async () => {
    const dir = tempDir('draft-rename-');
    const ref = commitAll(dir, { 'src/a.ts': 'a1\n' });
    git(dir, 'mv', 'src/a.ts', 'src/a2.ts');
    await discardHandOffDraft(dir, ref, { paths: ['src/a.ts'], unitOwned: ['src/**'] });
    expect(read(dir, 'src/a.ts')).toBe('a1\n');
    expect(existsSync(join(dir, 'src/a2.ts'))).toBe(false);
    expect(git(dir, 'status', '--porcelain')).not.toMatch(/^D /m);
  });
});

describe('F-97: a parent edit outside the unit paths is not wiped by the discard', () => {
  const files = { 'src/a.ts': 'a1\n', 'docs/x.md': 'x1\n' };
  const scope = { paths: ['src/a.ts'], unitOwned: ['src/**'] };

  it('the delegate left it alone: the parent edit stays', async () => {
    const dir = tempDir('draft-outside-');
    const ref = commitAll(dir, files);
    writeFileSync(join(dir, 'docs/x.md'), 'x-parent\n');
    writeFileSync(join(dir, 'src/a.ts'), 'a-delegate\n');
    const base: HandOffBase = new Map([['docs/x.md', Buffer.from('x-parent\n')]]);
    const reverted = await discardHandOffDraft(dir, ref, { ...scope, base });
    expect(read(dir, 'docs/x.md')).toBe('x-parent\n');
    expect(read(dir, 'src/a.ts')).toBe('a1\n');
    expect(reverted).toEqual(['src/a.ts']);
  });

  it('both sides edited it: the file returns to the base once, not the unit base', async () => {
    const dir = tempDir('draft-outside-both-');
    const ref = commitAll(dir, files);
    writeFileSync(join(dir, 'docs/x.md'), 'x-delegate\n');
    const base: HandOffBase = new Map([['docs/x.md', Buffer.from('x-parent\n')]]);
    const reverted = await discardHandOffDraft(dir, ref, { ...scope, base });
    expect(read(dir, 'docs/x.md')).toBe('x-parent\n');
    expect(reverted).toEqual(['docs/x.md']);
  });
});

describe('F-136: a delegate that wrote many files does not overflow the git command line', () => {
  it('1500 new files in the piece are removed', async () => {
    const dir = tempDir('draft-many-');
    const ref = commitAll(dir, { 'gen/keep.ts': 'k\n' });
    mkdirSync(join(dir, 'gen'), { recursive: true });
    for (let i = 0; i < 1500; i += 1)
      writeFileSync(join(dir, `gen/generated-file-number-${String(i).padStart(6, '0')}.ts`), 'x\n');
    const reverted = await discardHandOffDraft(dir, ref, {
      paths: ['gen/**'],
      unitOwned: ['gen/**'],
    });
    expect(reverted).toHaveLength(1500);
    expect(readdirSync(join(dir, 'gen'))).toEqual(['keep.ts']);
  }, 60_000);
});

describe('F-01: the discard never writes or removes through a link the delegate left', () => {
  it('a directory replaced by a link to the outside is not touched and is named', async () => {
    const dir = tempDir('draft-link-');
    const outside = tempDir('draft-link-outside-');
    const ref = commitAll(dir, { 'docs/a.md': 'a1\n', 'docs/b.md': 'b1\n', 'src/s.ts': 's1\n' });
    writeFileSync(join(outside, 'a.md'), 'OUTSIDE ORIGINAL\n');
    writeFileSync(join(outside, 'b.md'), 'OUTSIDE B\n');
    // Основа: родитель поправил docs/a.md и удалил docs/b.md до старта передачи.
    const base: HandOffBase = new Map([
      ['docs/a.md', Buffer.from('PARENT CONTENT\n')],
      ['docs/b.md', null],
    ]);
    rmSync(join(dir, 'docs'), { recursive: true, force: true });
    symlinkSync(outside, join(dir, 'docs'), 'junction');
    const refused: string[] = [];
    await discardHandOffDraft(
      dir,
      ref,
      { paths: ['src/s.ts'], unitOwned: ['src/**'], base },
      refused,
    );
    expect(read(outside, 'a.md')).toBe('OUTSIDE ORIGINAL\n');
    expect(existsSync(join(outside, 'b.md'))).toBe(true);
    // Сама ссылка снята и названа; каталог вернулся из базы единицы, правка родителя — из основы.
    expect(refused).toEqual(['docs']);
    expect(read(dir, 'docs/a.md')).toBe('PARENT CONTENT\n');
    expect(existsSync(join(dir, 'docs/b.md'))).toBe(false);
  });
});

describe('F-29: the parent-edits-reverted decision carries a verdict', () => {
  it('output.verdict is parent-reverted and names the lost files', () => {
    const lines: { data: { output: Record<string, unknown> } }[] = [];
    const deps = { registry: { live: () => ({ append: (l: never) => lines.push(l) }) } };
    const authored = {
      handOffId: 'h1',
      judged: { attribution: { counted: [{ path: 'src/b.ts', why: 'mixed' }] } },
    };
    noteParentEditsReverted(
      deps as never,
      { taskId: 't', unitId: 'u', stepId: 's' } as never,
      authored as never,
      ['src/b.ts'],
      [],
    );
    expect(lines).toHaveLength(1);
    expect(lines[0]?.data.output).toMatchObject({
      verdict: 'parent-reverted',
      parentEditsReverted: ['src/b.ts'],
    });
  });
});

describe('F-135: a git failure in the discard refuses the step', () => {
  it('a copy that is not a git repo gives code delegate-draft with the reason', async () => {
    const dir = tempDir('draft-nogit-');
    const state = {
      units: { u: { repoKey: 'r', after: [], ownedPaths: [], handedOver: [] } },
      created: { repos: [{ repoKey: 'r', baseRef: 'deadbeef' }] },
    };
    const deps = {
      layout: { config: join(dir, 'no-config.json') },
      registry: { live: () => ({ state, append: () => undefined }) },
    };
    const hooks = delegationDraftHooks(deps as never);
    const got = await hooks.preStep?.({
      taskId: 't',
      unitId: 'u',
      stepId: 's',
      round: 0,
      def: { id: 'work' },
      copyDir: dir,
      routing: { tier: { ok: true, escalation: { cause: { why: 'delegated-failure' } } } },
    } as never);
    expect(got?.verdict).toMatchObject({ ok: false, code: 'delegate-draft' });
    expect((got?.verdict as { reason: string }).reason).toMatch(/^delegate draft not discarded:/);
  });
});
