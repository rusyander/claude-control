import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { tempDir } from '../../journal/__fixtures__/journal-harness.ts';
import type { LiveTask } from '../../journal/resume.ts';
import {
  chunksByLength,
  delegationDraftHooks,
  discardHandOffDraft,
  noteParentEditsReverted,
} from './delegation-draft.ts';
import type { HandOffBase } from './hand-off-base.ts';

/**
 * Откат черновика делегата шага передачи на настоящей git-копии: переименование не через `git mv`
 * (F-42, F-44, F-200), пачки по длине командной строки (F-43, F-199, F-201, F-206), порядок записи
 * родительских файлов и git (F-207), запись об отказе по ссылке (F-162, F-202, F-204, F-205).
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

describe('F-42, F-44, F-200: a rename of the piece file by a plain move is undone without a base', () => {
  const scope = { paths: ['src/a.ts'], unitOwned: ['src/**'] };

  it('renameSync (not git mv): the old path comes back, the new one is gone, the real index is untouched', async () => {
    const dir = tempDir('draft-plain-mv-');
    const ref = commitAll(dir, { 'src/a.ts': 'a1\n' });
    renameSync(join(dir, 'src/a.ts'), join(dir, 'src/a2.ts'));
    const indexBefore = git(dir, 'ls-files', '-s');
    const reverted = await discardHandOffDraft(dir, ref, scope);
    expect(read(dir, 'src/a.ts')).toBe('a1\n');
    expect(existsSync(join(dir, 'src/a2.ts'))).toBe(false);
    expect(reverted).toEqual(expect.arrayContaining(['src/a.ts', 'src/a2.ts']));
    expect(git(dir, 'ls-files', '-s')).toBe(indexBefore);
    expect(readdirSync(join(dir, '.git')).filter((n) => n.includes('agentdeck-'))).toEqual([]);
  });

  it('a renamed-to file the base knows is a parent edit: it stays (F-20 kept)', async () => {
    const dir = tempDir('draft-plain-mv-base-');
    const ref = commitAll(dir, { 'src/a.ts': 'a1\n' });
    renameSync(join(dir, 'src/a.ts'), join(dir, 'src/a2.ts'));
    const base: HandOffBase = new Map([['src/a2.ts', Buffer.from('a1\n')]]);
    await discardHandOffDraft(dir, ref, { ...scope, base });
    expect(read(dir, 'src/a2.ts')).toBe('a1\n');
  });
});

describe('F-43, F-199, F-201, F-206: git paths are cut by command-line length, not by count', () => {
  it('chunksByLength keeps order, never exceeds the limit, and gives an oversize path its own chunk', () => {
    const list = ['a'.repeat(40), 'b'.repeat(40), 'c'.repeat(40), 'd'.repeat(100), 'e'.repeat(5)];
    const parts = chunksByLength(list, 100);
    expect(parts.flat()).toEqual(list);
    for (const part of parts)
      if (part.length > 1)
        expect(part.reduce((n, p) => n + p.length + 1, 0)).toBeLessThanOrEqual(100);
    expect(parts.find((p) => p.includes(list[3]!))).toEqual([list[3]]);
    expect(chunksByLength([])).toEqual([]);
  });

  it('200 new files with 170-character paths outside the unit are removed without an exception', async () => {
    const dir = tempDir('draft-long-');
    const ref = commitAll(dir, { 'src/a.ts': 'a1\n' });
    const names: string[] = [];
    for (let i = 0; i < 200; i += 1) {
      const rel = `gen/${'n'.repeat(160 - String(i).length)}${i}.ts`;
      names.push(rel);
      mkdirSync(dirname(join(dir, rel)), { recursive: true });
      writeFileSync(join(dir, rel), 'x\n');
    }
    expect(names[0]!.length).toBe(167);
    const reverted = await discardHandOffDraft(dir, ref, {
      paths: ['src/a.ts'],
      unitOwned: ['src/**'],
    });
    expect(reverted).toHaveLength(200);
    expect(existsSync(join(dir, 'gen')) ? readdirSync(join(dir, 'gen')) : []).toEqual([]);
  }, 60_000);
});

describe('F-207: a git failure leaves the parent files dirty, so the retry reports them', () => {
  it('index.lock stops the discard before the parent file is written back; after the lock is gone the retry returns it', async () => {
    const dir = tempDir('draft-lock-');
    const ref = commitAll(dir, { 'src/a.ts': 'a1\n', 'src/c.ts': 'c1\n' });
    const base: HandOffBase = new Map([['src/c.ts', Buffer.from('c-parent\n')]]);
    writeFileSync(join(dir, 'src/a.ts'), 'a-delegate\n');
    writeFileSync(join(dir, 'src/c.ts'), 'c-delegate\n');
    const lock = join(dir, '.git/index.lock');
    writeFileSync(lock, '');
    const scope = { paths: ['src/a.ts'], unitOwned: ['src/**'], base };
    await expect(discardHandOffDraft(dir, ref, scope)).rejects.toThrow();
    expect(read(dir, 'src/c.ts')).toBe('c-delegate\n');
    rmSync(lock);
    const reverted = await discardHandOffDraft(dir, ref, scope);
    expect(reverted).toEqual(['src/c.ts', 'src/a.ts']);
    expect(read(dir, 'src/c.ts')).toBe('c-parent\n');
  });
});

describe('F-162, F-202, F-204: the link refusal has its own outcome, not outside', () => {
  it('noteParentEditsReverted with refused paths writes verdict link-refused naming them and the removed links', () => {
    const lines: { data: { output: Record<string, unknown> } }[] = [];
    const deps = { registry: { live: () => ({ append: (l: never) => lines.push(l) }) } };
    noteParentEditsReverted(
      deps as never,
      { taskId: 't', unitId: 'u', stepId: 's' } as never,
      { handOffId: 'h1', judged: null },
      [],
      ['docs', 'src/p.ts'],
      ['docs'],
    );
    expect(lines).toHaveLength(1);
    expect(lines[0]?.data.output).toMatchObject({
      verdict: 'link-refused',
      handOffId: 'h1',
      files: ['docs', 'src/p.ts'],
      linksRemoved: ['docs'],
    });
  });
});

/** Хуки отката на шаге передачи — на настоящей копии (шаблон: `delegation-draft.links.test.ts`). */
function handOffHooks(ref: string, paths: string[]) {
  const lines: { data: { output: Record<string, unknown> } }[] = [];
  const task = {} as LiveTask;
  Object.assign(task, {
    state: {
      units: { u: { repoKey: 'r', after: [], ownedPaths: ['src/**'], handedOver: [] } },
      created: { repos: [{ repoKey: 'r', baseRef: ref }] },
      steps: {},
      handOffs: { h: { defId: 'hand-off-1', parentStepId: 'p', paths, seq: 1 } },
    },
    append: (l: never) => lines.push(l),
  });
  const deps = {
    layout: { config: join(tempDir('draft-rollback-config-'), 'no-config.json') },
    registry: { live: () => task },
  };
  return {
    hooks: delegationDraftHooks(deps as never),
    lines,
    step: (copyDir: string) =>
      ({
        taskId: 't',
        unitId: 'u',
        stepId: 's',
        round: 1,
        def: { id: 'hand-off-1' },
        copyDir,
        routing: { tier: { ok: true, escalation: { cause: { why: 'delegated-failure' } } } },
      }) as never,
  };
}

describe('F-205: a git failure after a link was removed still records the refusal', () => {
  it('the step is refused delegate-draft and the journal names the removed link', async () => {
    const dir = tempDir('draft-note-fail-');
    const ref = commitAll(dir, { 'docs/x.txt': 'orig\n', 'src/s.ts': 's1\n' });
    const outside = tempDir('draft-note-outside-');
    writeFileSync(join(outside, 'keep.txt'), 'keep\n');
    rmSync(join(dir, 'docs'), { recursive: true, force: true });
    symlinkSync(outside, join(dir, 'docs'), 'junction');
    writeFileSync(join(dir, '.git/index.lock'), '');
    const { hooks, lines, step } = handOffHooks(ref, ['src/s.ts']);
    const got = await hooks.preStep?.(step(dir));
    expect(got?.verdict).toMatchObject({ ok: false, code: 'delegate-draft' });
    expect(lines).toHaveLength(1);
    expect(lines[0]?.data.output).toMatchObject({
      verdict: 'link-refused',
      files: ['docs'],
      linksRemoved: ['docs'],
    });
    expect(read(outside, 'keep.txt')).toBe('keep\n');
  });
});
