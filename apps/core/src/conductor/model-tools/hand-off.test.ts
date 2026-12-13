import { describe, expect, it } from 'vitest';
import { toolPlanFor } from '@agentdeck/contracts/core/model-tools';
import { openFresh } from '../../journal/__fixtures__/journal-harness.ts';
import { readJournalLines } from '../../journal/read-lines.ts';
import { initialState } from '../../journal/reduce/reduce.ts';
import type { TaskFoldState } from '../../journal/reduce/reduce.types.ts';
import type { LiveTask } from '../../journal/resume.ts';
import { isHandOffDefId } from '../next/index.ts';
import { seedSession, toolDeps } from './__fixtures__/seed.ts';
import { bindingOf } from './binding.ts';
import {
  HAND_OFF_CHECK,
  HAND_OFF_DEPTH,
  HAND_OFF_LIMIT,
  HAND_OFFS_PER_STEP,
  HAND_OFFS_PER_TASK,
  STEP_STOPPED,
  handOff,
  openHandOffOf,
  pathsOutside,
} from './hand-off.ts';
import { handleModelTool, TOOL_NOT_IN_PLAN } from './model-tools.ts';

/**
 * `hand_off` (этап 18, P228): что вызывающий вправе передать — только пути своей единицы, внутри
 * копии; кому инструмент виден — шагам, которые правят код.
 */

function stateWith(
  unit: { ownedPaths: string[]; handedOver?: { path: string }[] },
  handOffs: TaskFoldState['handOffs'] = {},
): TaskFoldState {
  return {
    ...initialState('t'),
    units: { u1: { ...unit } },
    handOffs,
  } as unknown as TaskFoldState;
}

describe('hand_off paths', () => {
  it('a path outside the unit, absolute, or climbing out is outside', () => {
    const state = stateWith({ ownedPaths: ['src/**', 'pkg/a.ts'] });
    expect(pathsOutside(state, 'u1', ['src/x/y.ts', 'pkg/a.ts'])).toEqual([]);
    expect(pathsOutside(state, 'u1', ['tools/x.ts', 'pkg/b.ts'])).toEqual([
      'tools/x.ts',
      'pkg/b.ts',
    ]);
    expect(pathsOutside(state, 'u1', ['/etc/passwd', 'C:/x.ts', 'src/../tools/x.ts'])).toHaveLength(
      3,
    );
  });

  it('F-236/F-150 a glob in a handed path is outside (the judges would widen it); ./ and doubled slashes are the same path', () => {
    const state = stateWith({ ownedPaths: ['src/a?/**', 'pkg/a.ts'] });
    expect(
      pathsOutside(state, 'u1', ['src/a*/**', 'src/a1/{x,y}.ts', 'src/a[12]/x.ts']),
    ).toHaveLength(3);
    expect(pathsOutside(state, 'u1', ['./pkg/a.ts', 'pkg//a.ts', '.\\pkg\\a.ts'])).toEqual([]);
  });

  it('a path handed over to the unit is its own; a solo unit owns the whole copy', () => {
    expect(
      pathsOutside(
        stateWith({ ownedPaths: ['src/**'], handedOver: [{ path: 'lib/c.ts' }] }),
        'u1',
        ['lib/c.ts'],
      ),
    ).toEqual([]);
    expect(pathsOutside(stateWith({ ownedPaths: [] }), 'u1', ['anything/at/all.ts'])).toEqual([]);
    expect(pathsOutside(stateWith({ ownedPaths: [] }), 'u1', ['../out.ts'])).toEqual(['../out.ts']);
    expect(pathsOutside(stateWith({ ownedPaths: [] }), 'missing', ['a.ts'])).toEqual(['a.ts']);
  });

  it('the open hand-off of a step is the unsettled one', () => {
    const base = {
      unitId: 'u1',
      defId: 'hand-off-1',
      what: 'w',
      paths: ['a.ts'],
      check: 'c',
    };
    const state = stateWith(
      { ownedPaths: [] },
      {
        h1: {
          ...base,
          parentStepId: 'p1',
          seq: 1,
          settled: { outcome: 'done', childStepId: 'c', reason: 'r', seq: 2 },
        },
        h2: { ...base, defId: 'hand-off-2', parentStepId: 'p1', seq: 3, settled: null },
      },
    );
    expect(openHandOffOf(state, 'p1')).toBe('h2');
    expect(openHandOffOf(state, 'p2')).toBeNull();
  });
});

/** Задача с одним шагом работы единицы `u1` репозитория `r1`; `append` запоминает записанное. */
function liveWith(): { task: LiveTask; appended: unknown[] } {
  const appended: unknown[] = [];
  const state = {
    ...initialState('t'),
    created: { repos: [{ repoKey: 'r1', path: '/repo', baseRef: 'main' }] },
    units: { u1: { ownedPaths: ['src/**'], repoKey: 'r1' } },
    steps: { s1: { state: 'running', stepDefId: 'work', unitId: 'u1' } },
    handOffs: {},
  } as unknown as TaskFoldState;
  const task = { state, append: (line: unknown) => appended.push(line) } as unknown as LiveTask;
  return { task, appended };
}

const BINDING = { taskId: 't', sessionId: 'x', stepId: 's1', unitId: 'u1', stepKind: 'work' };
const CALL = { what: 'w', paths: ['src/a.ts'], check: 'unit-tests' };
const registryOf = (...ids: string[]) => ({
  value: { units: {}, machinery: [], rejected: [], checks: ids.map((id) => ({ id })) },
});

describe('hand_off check against the check registry', () => {
  it('a check the registry does not know is refused hand-off-check, names the known ones, writes nothing', () => {
    const { task, appended } = liveWith();
    const got = handOff(task, BINDING, CALL, {
      checkRegistry: () => registryOf('lint', 'types') as never,
    });
    expect(got).toMatchObject({ ok: false, code: HAND_OFF_CHECK });
    expect(!got.ok && got.message).toContain('lint, types');
    expect(appended).toEqual([]);
  });

  it('a known check opens the hand-off and the reply says it was validated; the registry is read for the unit repository', () => {
    const { task, appended } = liveWith();
    const asked: unknown[] = [];
    const got = handOff(task, BINDING, CALL, {
      checkRegistry: (repo) => {
        asked.push(repo);
        return registryOf('unit-tests') as never;
      },
    });
    expect(got).toMatchObject({ ok: true, result: { checkValidated: true } });
    expect(asked).toEqual([{ repoKey: 'r1', path: '/repo' }]);
    expect(appended).toHaveLength(1);
  });

  it('no registry port, or a registry not read yet: the hand-off opens as before and the reply names why the check was not validated', () => {
    const none = handOff(liveWith().task, BINDING, CALL, {});
    expect(none).toMatchObject({
      ok: true,
      result: { checkValidated: 'not validated: check registry is not wired' },
    });
    const cold = handOff(liveWith().task, BINDING, CALL, {
      checkRegistry: () => ({ unknown: 'not read yet' }),
    });
    expect(cold).toMatchObject({
      ok: true,
      result: { checkValidated: 'not validated: not read yet' },
    });
  });
});

describe('hand_off of a stopped step and the hand-off limit', () => {
  it('F-100 a step already stopped by a signal is refused step-stopped with the reason, nothing is written', () => {
    const { task, appended } = liveWith();
    (task.state.steps.s1 as unknown as { stops: string[] }).stops = ['budget: out of tokens'];
    const got = handOff(task, BINDING, CALL, {});
    expect(got).toMatchObject({ ok: false, code: STEP_STOPPED });
    expect(!got.ok && got.message).toContain('budget: out of tokens');
    expect(appended).toEqual([]);
  });

  it('F-121 the N+1-th hand-off of one step is refused hand-off-limit, the N-th still opens', () => {
    const settled = (n: number) => ({
      unitId: 'u1',
      defId: `hand-off-${n}`,
      what: 'w',
      paths: ['a.ts'],
      check: 'c',
      parentStepId: 's1',
      seq: n,
      settled: { outcome: 'done', childStepId: `c${n}`, reason: 'r', seq: n + 1 },
    });
    const withSettled = (count: number) => {
      const live = liveWith();
      live.task.state.handOffs = Object.fromEntries(
        Array.from({ length: count }, (_, i) => [`h${i + 1}`, settled(i + 1)]),
      ) as unknown as TaskFoldState['handOffs'];
      return live;
    };
    const last = withSettled(HAND_OFFS_PER_STEP - 1);
    expect(handOff(last.task, BINDING, CALL, {})).toMatchObject({ ok: true });
    const over = withSettled(HAND_OFFS_PER_STEP);
    const got = handOff(over.task, BINDING, CALL, {});
    expect(got).toMatchObject({ ok: false, code: HAND_OFF_LIMIT });
    expect(over.appended).toEqual([]);
  });

  const entryOf = (n: number, parent: string) => ({
    unitId: 'u2',
    defId: `hand-off-${n}`,
    what: 'w',
    paths: [],
    check: 'c',
    parentStepId: parent,
    seq: n,
    settled: { outcome: 'done', childStepId: `c${n}`, reason: 'r', seq: n + 1 },
  });
  const withTaskHandOffs = (count: number) => {
    const live = liveWith();
    live.task.state.handOffs = Object.fromEntries(
      Array.from({ length: count }, (_, i) => [`h${i + 1}`, entryOf(i + 1, `other${i}`)]),
    ) as unknown as TaskFoldState['handOffs'];
    return live;
  };

  it('F-121 the task-wide limit is a real cap, below the width isHandOffDefId parses; the last hand-off still opens, the next is refused', () => {
    // Предел задачи — не «практически нет»: 99999 открывало бы сколько угодно дочерних сессий.
    expect(HAND_OFFS_PER_TASK).toBeLessThanOrEqual(1000);
    expect(HAND_OFFS_PER_TASK).toBeGreaterThan(HAND_OFFS_PER_STEP);
    expect(isHandOffDefId(`hand-off-${HAND_OFFS_PER_TASK}`)).toBe(true);
    const last = withTaskHandOffs(HAND_OFFS_PER_TASK - 1);
    expect(handOff(last.task, BINDING, CALL, {})).toMatchObject({ ok: true });
    expect((last.appended[0] as { data: { defId: string } }).data.defId).toBe(
      `hand-off-${HAND_OFFS_PER_TASK}`,
    );
    const over = withTaskHandOffs(HAND_OFFS_PER_TASK);
    expect(handOff(over.task, BINDING, CALL, {})).toMatchObject({
      ok: false,
      code: HAND_OFF_LIMIT,
    });
    expect(over.appended).toEqual([]);
  });

  it('F-121 the depth guard sees the child of the very last allowed hand-off: it cannot hand off again', () => {
    const live = withTaskHandOffs(HAND_OFFS_PER_TASK - 1);
    const lastId = `hand-off-${HAND_OFFS_PER_TASK}`;
    live.task.state.handOffs = {
      ...live.task.state.handOffs,
      hlast: { ...entryOf(HAND_OFFS_PER_TASK, 's1'), unitId: 'u1', settled: null },
    } as unknown as TaskFoldState['handOffs'];
    (live.task.state.steps as Record<string, unknown>)['child'] = {
      state: 'running',
      stepDefId: lastId,
      unitId: 'u1',
    };
    const got = handOff(live.task, { ...BINDING, stepId: 'child' }, CALL, {});
    expect(got).toMatchObject({ ok: false, code: HAND_OFF_DEPTH });
    expect(live.appended).toEqual([]);
  });
});

describe('hand_off in the step tool plan', () => {
  it('steps that edit code see it; review, plan and chat do not', () => {
    for (const kind of ['work', 'fix', 'custom'])
      expect(toolPlanFor(kind)?.modelTools).toContain('hand_off');
    for (const kind of ['review', 'plan', 'chat'])
      expect(toolPlanFor(kind)?.modelTools ?? []).not.toContain('hand_off');
  });

  it('F-233 the model tool entry refuses hand_off from a review step: tool-not-in-plan, nothing written', async () => {
    const fresh = await openFresh();
    try {
      const seeded = seedSession(fresh.task, { stepKind: 'review' });
      const bound = bindingOf(fresh.task, seeded.sessionId);
      if (!('binding' in bound)) throw new Error(bound.reason);
      const before = readJournalLines(fresh.task.dir, fresh.task.taskId).lines.length;
      const got = await handleModelTool(fresh.task, bound.binding, 'hand_off', CALL, toolDeps());
      expect(got).toMatchObject({ ok: false, code: TOOL_NOT_IN_PLAN });
      expect(readJournalLines(fresh.task.dir, fresh.task.taskId).lines.length).toBe(before);
    } finally {
      fresh.task.close();
    }
  });
});
