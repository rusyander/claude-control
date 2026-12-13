import { execFileSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { tempDir } from '../../journal/__fixtures__/journal-harness.ts';
import type { LiveTask } from '../../journal/resume.ts';
import { delegationDraftHooks, discardHandOffDraft } from './delegation-draft.ts';
import { handOffBaseOf, noteHandOffBase, type HandOffBase } from './hand-off-base.ts';

/**
 * Откат черновика делегата и ссылки, которые тот оставил в копии (F-06, F-09, F-10, F-20, F-83,
 * F-112): git ходит сквозь соединение каталогов, поэтому откат снимает саму ссылку и не пишет и не
 * стирает ничего вне копии. Настоящий git и настоящие соединения (на Linux — симлинки каталогов).
 */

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

const read = (dir: string, rel: string): string => readFileSync(join(dir, rel), 'utf8');
const isLink = (p: string): boolean =>
  lstatSync(p, { throwIfNoEntry: false })?.isSymbolicLink() === true;

/** Папка вне копии с файлами, которых откат трогать не вправе. */
function outsideFolder(files: Record<string, string>): string {
  const out = tempDir('draft-links-outside-');
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(dirname(join(out, rel)), { recursive: true });
    writeFileSync(join(out, rel), content);
  }
  return out;
}

/** Файл или каталог копии заменён соединением на `outside`. */
function replaceWithLink(dir: string, rel: string, outside: string): void {
  rmSync(join(dir, rel), { recursive: true, force: true });
  symlinkSync(outside, join(dir, rel), 'junction');
}

describe('F-06, F-10: a piece file replaced by a link is never followed by the discard', () => {
  it('base-less: the piece path itself is a junction to a folder outside; the folder survives and the file comes back', async () => {
    const dir = tempDir('draft-links-piece-');
    const ref = commitAll(dir, { 'src/s.ts': 's1\n', 'src/t.ts': 't1\n' });
    const outside = outsideFolder({ 'keep.txt': 'keep\n' });
    replaceWithLink(dir, 'src/s.ts', outside);
    const refused: string[] = [];
    const reverted = await discardHandOffDraft(
      dir,
      ref,
      { paths: ['src/s.ts', 'src/new.ts'], unitOwned: ['src/**'], base: new Map() },
      refused,
    );
    expect(read(outside, 'keep.txt')).toBe('keep\n');
    expect(isLink(join(dir, 'src/s.ts'))).toBe(false);
    expect(read(dir, 'src/s.ts')).toBe('s1\n');
    expect(refused).toContain('src/s.ts');
    expect(reverted).toContain('src/s.ts');
  });

  it('the fusion candidate revert shape (no piece, no unit paths, clean-start base) leaves the folder too', async () => {
    const dir = tempDir('draft-links-fusion-');
    const ref = commitAll(dir, { 'src/s.ts': 's1\n', 'src/t.ts': 't1\n' });
    const outside = outsideFolder({ 'precious.txt': 'precious\n' });
    replaceWithLink(dir, 'src/s.ts', outside);
    const base: HandOffBase = new Map();
    const left: string[] = [];
    const reverted = await discardHandOffDraft(dir, ref, { paths: [], unitOwned: [], base }, left);
    expect(read(outside, 'precious.txt')).toBe('precious\n');
    expect(read(dir, 'src/s.ts')).toBe('s1\n');
    expect(reverted).toContain('src/s.ts');
    expect(left).toContain('src/s.ts');
  });
});

describe('F-06, F-83: a base file replaced by a link does not break the rollback half-way', () => {
  it('the link is named, removed itself and the file takes the parent content; other files are rolled back', async () => {
    const dir = tempDir('draft-links-base-');
    const ref = commitAll(dir, { 'src/p.ts': 'p1\n', 'src/q.ts': 'q1\n', 'src/s.ts': 's1\n' });
    const outside = outsideFolder({ 'keep.txt': 'keep\n' });
    const base: HandOffBase = new Map([
      ['src/p.ts', Buffer.from('p-parent\n')],
      ['src/q.ts', Buffer.from('q-parent\n')],
    ]);
    replaceWithLink(dir, 'src/p.ts', outside);
    writeFileSync(join(dir, 'src/q.ts'), 'q-delegate\n');
    writeFileSync(join(dir, 'src/s.ts'), 's-delegate\n');
    const refused: string[] = [];
    await discardHandOffDraft(
      dir,
      ref,
      { paths: ['src/s.ts'], unitOwned: ['src/**'], base },
      refused,
    );
    expect(read(outside, 'keep.txt')).toBe('keep\n');
    expect(isLink(join(dir, 'src/p.ts'))).toBe(false);
    expect(read(dir, 'src/p.ts')).toBe('p-parent\n');
    expect(read(dir, 'src/q.ts')).toBe('q-parent\n');
    expect(read(dir, 'src/s.ts')).toBe('s1\n');
    expect(refused).toEqual(['src/p.ts']);
  });

  it('a base file that cannot be written back is named in refused and the rest goes on', async () => {
    const dir = tempDir('draft-links-unwritable-');
    const ref = commitAll(dir, { 'src/d.ts': 'd1\n', 'src/q.ts': 'q1\n', 'src/s.ts': 's1\n' });
    const task = {} as LiveTask;
    writeFileSync(join(dir, 'src/d.ts'), 'd-parent\n');
    writeFileSync(join(dir, 'src/q.ts'), 'q-parent\n');
    expect(noteHandOffBase(task, 'h', dir, ['src/d.ts', 'src/q.ts'])).toBe(true);
    // Делегат заменил файл основы каталогом: запись основы по `src/d.ts` невозможна.
    rmSync(join(dir, 'src/d.ts'));
    mkdirSync(join(dir, 'src/d.ts'));
    writeFileSync(join(dir, 'src/d.ts/inner.txt'), 'x\n');
    writeFileSync(join(dir, 'src/q.ts'), 'q-delegate\n');
    writeFileSync(join(dir, 'src/s.ts'), 's-delegate\n');
    const base = handOffBaseOf(task, 'h')!;
    const refused: string[] = [];
    await discardHandOffDraft(
      dir,
      ref,
      { paths: ['src/s.ts'], unitOwned: ['src/**'], base },
      refused,
    );
    expect(refused).toContain('src/d.ts');
    expect(read(dir, 'src/q.ts')).toBe('q-parent\n');
    expect(read(dir, 'src/s.ts')).toBe('s1\n');
  });
});

describe('F-112: a directory replaced by a link gets its tracked content back, the draft behind the link is gone', () => {
  it('docs is a junction to a folder with the delegate draft: docs/a.md is the base file again', async () => {
    const dir = tempDir('draft-links-dir-');
    const ref = commitAll(dir, { 'docs/a.md': 'a1\n', 'docs/c.md': 'c1\n', 'src/s.ts': 's1\n' });
    const outside = outsideFolder({ 'a.md': 'DELEGATE DRAFT\n', 'extra.md': 'extra\n' });
    replaceWithLink(dir, 'docs', outside);
    writeFileSync(join(dir, 'src/s.ts'), 's-delegate\n');
    const refused: string[] = [];
    const removed: string[] = [];
    await discardHandOffDraft(
      dir,
      ref,
      { paths: ['src/s.ts'], unitOwned: ['src/**'], base: new Map() },
      refused,
      removed,
    );
    expect(read(outside, 'a.md')).toBe('DELEGATE DRAFT\n');
    expect(existsSync(join(outside, 'extra.md'))).toBe(true);
    expect(isLink(join(dir, 'docs'))).toBe(false);
    expect(read(dir, 'docs/a.md')).toBe('a1\n');
    expect(read(dir, 'docs/c.md')).toBe('c1\n');
    expect(read(dir, 'src/s.ts')).toBe('s1\n');
    expect(removed).toEqual(['docs']);
    expect(git(dir, 'status', '--porcelain')).toBe('');
  });
});

describe('F-20: a similar file the parent added is not taken for the delegate rename', () => {
  it('piece/a.ts is deleted, other/b.ts (parent, in the base) looks like its copy: it stays', async () => {
    const dir = tempDir('draft-links-rename-');
    const body = Array.from({ length: 20 }, (_, i) => `line ${i}`).join('\n');
    const ref = commitAll(dir, { 'piece/a.ts': `${body}\n`, 'keep/z.ts': 'z\n' });
    mkdirSync(join(dir, 'other'), { recursive: true });
    writeFileSync(join(dir, 'other/b.ts'), `${body}\nplus\n`);
    git(dir, 'add', 'other/b.ts');
    const base: HandOffBase = new Map([['other/b.ts', Buffer.from(`${body}\nplus\n`)]]);
    rmSync(join(dir, 'piece/a.ts'));
    const reverted = await discardHandOffDraft(dir, ref, {
      paths: ['piece/a.ts'],
      unitOwned: ['piece/**', 'other/**'],
      base,
    });
    expect(existsSync(join(dir, 'other/b.ts'))).toBe(true);
    expect(read(dir, 'piece/a.ts')).toBe(`${body}\n`);
    expect(reverted).toEqual(['piece/a.ts']);
  });
});

/** Хуки отката на шаге без передачи и на шаге передачи — на настоящей копии. */
function hooksOf(
  ref: string,
  options: { handOff?: { task: LiveTask; paths: string[] } } = {},
): {
  hooks: ReturnType<typeof delegationDraftHooks>;
  lines: { data: { output: Record<string, unknown> } }[];
  step: (copyDir: string) => never;
} {
  const lines: { data: { output: Record<string, unknown> } }[] = [];
  const state = {
    units: { u: { repoKey: 'r', after: [], ownedPaths: ['src/**'], handedOver: [] } },
    created: { repos: [{ repoKey: 'r', baseRef: ref }] },
    steps: {},
    handOffs: options.handOff
      ? { h: { defId: 'hand-off-1', parentStepId: 'p', paths: options.handOff.paths, seq: 1 } }
      : {},
  };
  const task = options.handOff?.task ?? ({} as LiveTask);
  Object.assign(task, { state, append: (l: never) => lines.push(l) });
  const deps = {
    layout: { config: join(tempDir('draft-links-config-'), 'no-config.json') },
    registry: { live: () => task },
  };
  return {
    hooks: delegationDraftHooks(deps as never),
    lines,
    step: (copyDir) =>
      ({
        taskId: 't',
        unitId: 'u',
        stepId: 's',
        round: 1,
        def: { id: options.handOff ? 'hand-off-1' : 'work' },
        copyDir,
        routing: { tier: { ok: true, escalation: { cause: { why: 'delegated-failure' } } } },
      }) as never,
  };
}

describe('F-09: the rollback outside a hand-off removes the link first, then resets', () => {
  it('a tracked directory replaced by a junction: the folder behind it keeps every file, docs is the base again', async () => {
    const dir = tempDir('draft-links-reset-');
    const ref = commitAll(dir, { 'docs/x.txt': 'orig\n' });
    const outside = outsideFolder({
      'x.txt': 'OUT-X\n',
      'precious.txt': 'precious\n',
      'deep/y.txt': 'y\n',
    });
    replaceWithLink(dir, 'docs', outside);
    const { hooks, lines, step } = hooksOf(ref);
    const got = await hooks.preStep?.(step(dir));
    expect(got?.verdict).toEqual({ ok: true });
    expect(read(outside, 'x.txt')).toBe('OUT-X\n');
    expect(existsSync(join(outside, 'precious.txt'))).toBe(true);
    expect(existsSync(join(outside, 'deep/y.txt'))).toBe(true);
    expect(isLink(join(dir, 'docs'))).toBe(false);
    expect(read(dir, 'docs/x.txt')).toBe('orig\n');
    expect(lines).toHaveLength(1);
    expect(lines[0]?.data.output).toMatchObject({
      verdict: 'link-refused',
      files: ['docs'],
      linksRemoved: ['docs'],
    });
  });

  it('an untracked junction is removed as a link too and a clean copy writes no journal line', async () => {
    const dir = tempDir('draft-links-untracked-');
    const ref = commitAll(dir, { 'src/a.ts': 'a1\n' });
    const outside = outsideFolder({ 'keep.txt': 'keep\n' });
    symlinkSync(outside, join(dir, 'lnk'), 'junction');
    const first = hooksOf(ref);
    await first.hooks.preStep?.(first.step(dir));
    expect(read(outside, 'keep.txt')).toBe('keep\n');
    expect(existsSync(join(dir, 'lnk'))).toBe(false);
    const second = hooksOf(ref);
    await second.hooks.preStep?.(second.step(dir));
    expect(second.lines).toHaveLength(0);
  });
});

describe('F-112: a hand-off path that stays outside the rollback stops the step', () => {
  it('a base file that cannot be written back refuses the step with the path named', async () => {
    const dir = tempDir('draft-links-refuse-');
    const ref = commitAll(dir, { 'src/d.ts': 'd1\n', 'src/s.ts': 's1\n' });
    writeFileSync(join(dir, 'src/d.ts'), 'd-parent\n');
    const task = {} as LiveTask;
    expect(noteHandOffBase(task, 'h', dir, ['src/d.ts'])).toBe(true);
    rmSync(join(dir, 'src/d.ts'));
    mkdirSync(join(dir, 'src/d.ts'));
    writeFileSync(join(dir, 'src/d.ts/inner.txt'), 'x\n');
    const { hooks, step } = hooksOf(ref, { handOff: { task, paths: ['src/s.ts'] } });
    const got = await hooks.preStep?.(step(dir));
    expect(got?.verdict).toMatchObject({ ok: false, code: 'delegate-draft' });
    expect((got?.verdict as { reason: string }).reason).toMatch(/src\/d\.ts not rolled back/);
  });
});
