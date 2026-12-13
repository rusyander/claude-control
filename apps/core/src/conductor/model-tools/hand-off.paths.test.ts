import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { JournalLine } from '@agentdeck/contracts/core/journal';
import { tempDir } from '../../journal/__fixtures__/journal-harness.ts';
import { initialState } from '../../journal/reduce/reduce.ts';
import type { TaskFoldState } from '../../journal/reduce/reduce.types.ts';
import type { LiveTask } from '../../journal/resume.ts';

/**
 * Пути `hand_off` (F-67, F-68, F-69, F-129, F-133, F-235, F-259–F-261): один вид пути в суде и в
 * журнале, имя файла с символами маски, регистр как у суда владения хоста — флаг регистра подменяется
 * на границе, поэтому обе ветки идут на любом хосте.
 */

const fold = vi.hoisted(() => ({ value: true }));

vi.mock('../gates/index.ts', async (original) => {
  const real = await original<typeof import('../gates/index.ts')>();
  return {
    ...real,
    get OWNERSHIP_FOLD_CASE(): boolean {
      return fold.value;
    },
  };
});

const { HAND_OFF_GLOB, HAND_OFF_PATHS, handOff, handOffsView, pathsOutside } =
  await import('./hand-off.ts');

function stateWith(unit: { ownedPaths: string[]; handedOver?: { path: string }[] }): TaskFoldState {
  return {
    ...initialState('t'),
    units: { u1: { ...unit } },
    handOffs: {},
  } as unknown as TaskFoldState;
}

describe('F-235, F-259, F-260: the case rule is the ownership judge of the host', () => {
  const state = stateWith({ ownedPaths: ['src/**', 'pkg/a.ts'] });
  const handed = ['SRC/x/y.ts', 'Pkg/A.ts'];

  it('case-folding host: a path differing only by case is the unit file', () => {
    fold.value = true;
    expect(pathsOutside(state, 'u1', handed)).toEqual([]);
    expect(pathsOutside(state, 'u1', ['TOOLS/x.ts'])).toEqual(['TOOLS/x.ts']);
  });

  it('case-sensitive host: the same spelling is another path, outside', () => {
    fold.value = false;
    expect(pathsOutside(state, 'u1', handed)).toEqual(handed);
  });
});

describe('F-129, F-68: one spelling of a path', () => {
  it('src/./a.ts, src//a.ts, ./src/a.ts and .\\src\\a.ts are the owned src/a.ts', () => {
    const state = stateWith({ ownedPaths: ['src/a.ts'] });
    expect(
      pathsOutside(state, 'u1', [
        'src/./a.ts',
        'src//a.ts',
        './src/a.ts',
        '././src/a.ts',
        '.\\src\\a.ts',
      ]),
    ).toEqual([]);
    expect(pathsOutside(state, 'u1', ['src/./b.ts'])).toEqual(['src/./b.ts']);
  });

  it('a climbing path stays outside however it is spelled', () => {
    const state = stateWith({ ownedPaths: ['**'] });
    expect(pathsOutside(state, 'u1', ['src/./../x.ts', './../x.ts'])).toHaveLength(2);
  });
});

/** Задача с шагом работы `s1` единицы `u1`; `append` запоминает записанное. */
function liveWith(owned: string[]): { task: LiveTask; appended: { data: { paths: string[] } }[] } {
  const appended: { data: { paths: string[] } }[] = [];
  const state = {
    ...initialState('t'),
    created: { repos: [{ repoKey: 'r1', path: '/repo', baseRef: 'main' }] },
    units: { u1: { ownedPaths: owned, repoKey: 'r1' } },
    steps: { s1: { state: 'running', stepDefId: 'work', unitId: 'u1' } },
    handOffs: {},
  } as unknown as TaskFoldState;
  const task = {
    state,
    append: (line: never) => appended.push(line),
  } as unknown as LiveTask;
  return { task, appended };
}

const BINDING = { taskId: 't', sessionId: 'x', stepId: 's1', unitId: 'u1', stepKind: 'work' };
const call = (paths: string[]) => ({ what: 'w', paths, check: 'unit-tests' });

describe('F-68, F-69: the journal gets the path as the judge saw it', () => {
  it('./src//a.ts and src/./b.ts are written as src/a.ts and src/b.ts, a repeat is one entry', () => {
    fold.value = true;
    const { task, appended } = liveWith(['src/**']);
    const got = handOff(task, BINDING, call(['./src//a.ts', 'src/./b.ts', 'src/a.ts']), {
      copyDirOf: () => undefined,
    });
    expect(got).toMatchObject({ ok: true });
    expect(appended).toHaveLength(1);
    expect(appended[0]?.data.paths).toEqual(['src/a.ts', 'src/b.ts']);
  });
});

describe('F-67: a file whose own name has glob characters is handed by name', () => {
  const route = 'app/[id]/page.tsx';
  const copyWith = (): string => {
    const dir = tempDir('hand-off-route-');
    mkdirSync(dirname(join(dir, route)), { recursive: true });
    writeFileSync(join(dir, route), 'x\n');
    return dir;
  };

  it('the unit owns app/**: the existing route file is accepted and journaled as named', () => {
    fold.value = true;
    const dir = copyWith();
    const { task, appended } = liveWith(['app/**']);
    const got = handOff(task, BINDING, call([route]), { copyDirOf: () => dir });
    expect(got).toMatchObject({ ok: true });
    expect(appended[0]?.data.paths).toEqual([route]);
  });

  it('the unit owns exactly that route file: it is its own file, not a character class', () => {
    fold.value = true;
    const dir = copyWith();
    const { task } = liveWith([route]);
    expect(handOff(task, BINDING, call([route]), { copyDirOf: () => dir })).toMatchObject({
      ok: true,
    });
  });

  it('a mask, or a bracket name with no such file, is refused with its own code and text', () => {
    fold.value = true;
    const dir = copyWith();
    const { task, appended } = liveWith(['app/**']);
    for (const paths of [['app/*.tsx'], ['app/[id]/missing.tsx'], ['app/{a,b}.ts']]) {
      const got = handOff(task, BINDING, call(paths), { copyDirOf: () => dir });
      expect(got).toMatchObject({ ok: false, code: HAND_OFF_GLOB });
      expect(!got.ok && got.message).toContain('glob characters');
    }
    expect(appended).toEqual([]);
  });

  it('no copy known (or the lookup throws): the old refusal of a glob path stays', () => {
    fold.value = true;
    const { task } = liveWith(['app/**']);
    expect(handOff(task, BINDING, call([route]), { copyDirOf: () => undefined })).toMatchObject({
      ok: false,
      code: HAND_OFF_GLOB,
    });
    const thrown = handOff(task, BINDING, call([route]), {
      copyDirOf: () => {
        throw new Error('no journal');
      },
    });
    expect(thrown).toMatchObject({ ok: false, code: HAND_OFF_GLOB });
  });

  it('a path outside the unit keeps hand-off-paths', () => {
    fold.value = true;
    const { task } = liveWith(['app/**']);
    expect(handOff(task, BINDING, call(['tools/x.ts']), {})).toMatchObject({
      ok: false,
      code: HAND_OFF_PATHS,
    });
  });
});

describe('F-261: odd spellings of a path', () => {
  it('a NUL byte is refused; %2e%2e is an ordinary name, not a climb; NFD is not the NFC path', () => {
    // 'lib/é.ts' below: first the precomposed é (U+00E9), second e + combining acute (U+0301).
    fold.value = true;
    const state = stateWith({ ownedPaths: ['src/**', 'lib/é.ts'] });
    expect(pathsOutside(state, 'u1', ['src/a\0.ts'])).toEqual(['src/a\0.ts']);
    expect(pathsOutside(state, 'u1', ['src/%2e%2e/x.ts'])).toEqual([]);
    expect(pathsOutside(state, 'u1', ['%2e%2e/x.ts'])).toEqual(['%2e%2e/x.ts']);
    expect(pathsOutside(state, 'u1', ['lib/é.ts'])).toEqual([]);
    expect(pathsOutside(state, 'u1', ['lib/é.ts'])).toEqual(['lib/é.ts']);
  });
});

describe('F-133: a path the rollback left under a link reaches core_state', () => {
  it('linkRefused lists the refused paths without the links the rollback removed itself', () => {
    const state = {
      ...initialState('t'),
      units: { u1: {} },
      handOffs: {
        h1: {
          unitId: 'u1',
          defId: 'hand-off-1',
          what: 'w',
          paths: ['src/a.ts'],
          check: 'c',
          parentStepId: 's1',
          seq: 1,
          settled: null,
        },
      },
    } as unknown as TaskFoldState;
    const lines = [
      {
        kind: 'decision',
        data: {
          class: 'ownership',
          output: {
            verdict: 'link-refused',
            handOffId: 'h1',
            files: ['docs', 'src/p.ts'],
            linksRemoved: ['docs'],
          },
        },
      },
      {
        kind: 'decision',
        data: {
          class: 'ownership',
          output: {
            verdict: 'parent-reverted',
            handOffId: 'h1',
            parentEditsReverted: ['src/b.ts'],
          },
        },
      },
    ] as unknown as JournalLine[];
    expect(handOffsView(state, 's1', () => lines)).toMatchObject([
      { handOffId: 'h1', linkRefused: ['src/p.ts'], parentEditsReverted: ['src/b.ts'] },
    ]);
    expect(handOffsView(state, 's1', () => [])).toMatchObject([{ linkRefused: [] }]);
  });
});
