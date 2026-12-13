import { describe, expect, it } from 'vitest';
import type { JournalLine } from '@agentdeck/contracts/core/journal';
import { initialState, reduce } from '../../journal/reduce/reduce.ts';
import type { TaskFoldState } from '../../journal/reduce/reduce.types.ts';
import { newId } from '../../lib/ids/uuidv7.ts';
import { INTEGRATION_ROLE } from './integrated.ts';
import {
  blockingFindingsOf,
  consequenceViewOf,
  gatePartOf,
  ownedNowIn,
  OWNERSHIP_FOLD_CASE,
  siblingBriefOf,
  siblingScopeOf,
} from './siblings.ts';

/**
 * Соседи единицы деления на свёртке настоящих строк `unit.created`: порядок по `after`
 * транзитивно в обе стороны, единица интеграции и единица без деления — без соседей (как прежде).
 */

const TASK = newId();
const SPLIT = newId();
const [A, B, C, I, SOLO] = [newId(), newId(), newId(), newId(), newId()];

function fold(withIntegration = true): TaskFoldState {
  let state = initialState(TASK);
  let seq = 0;
  const unit = (unitId: string, name: string, paths: string[], after: string[], extra = {}) => {
    seq += 1;
    const line = {
      v: 1,
      seq,
      at: seq,
      mono: seq,
      bootId: TASK,
      taskId: TASK,
      kind: 'unit.created',
      actor: 'core',
      data: {
        unitId,
        name,
        repoKey: 'r1',
        branch: `b/${name}`,
        ownedPaths: paths,
        after,
        contract: false,
        splitId: SPLIT,
        ...extra,
      },
    } as JournalLine;
    state = reduce(state, line);
  };
  unit(A, 'a', ['a/**'], []);
  unit(B, 'b', ['b/**'], [A], { role: 'implement' });
  unit(C, 'c', ['c/**'], [B]);
  if (withIntegration) unit(I, 'join', [], [A, B, C], { role: INTEGRATION_ROLE });
  unit(SOLO, 'solo', ['**'], [], { splitId: null });
  return state;
}

const BLOCKING = ['a/x.ts', 'b/y.ts', 'c/z.ts', 'nobody.ts'].map((file) => ({
  file,
  line: 1,
  severity: 'blocking',
  text: 't',
}));

describe('split siblings over the fold', () => {
  it('order is transitive both ways; the integration unit is named as one', () => {
    const units = fold().units;
    const brief = (id: string) =>
      Object.fromEntries(siblingBriefOf(units, id).map((s) => [s.name, s.order]));
    expect(brief(B)).toEqual({ a: 'before', c: 'after', join: 'after' });
    expect(brief(C)).toEqual({ a: 'before', b: 'before', join: 'after' });
    expect(brief(A)).toEqual({ b: 'after', c: 'after', join: 'after' });
    expect(siblingBriefOf(units, B).find((s) => s.name === 'join')?.integration).toBe(true);
    expect(siblingBriefOf(units, I)).toEqual([]);
    expect(siblingBriefOf(units, SOLO)).toEqual([]);
  });

  it('blocking findings: a work unit drops sibling files only; integration and solo units keep all', () => {
    const units = fold().units;
    expect(blockingFindingsOf(BLOCKING, units, B).map((f) => f.file)).toEqual([
      'b/y.ts',
      'nobody.ts',
    ]);
    expect(blockingFindingsOf(BLOCKING, units, I)).toHaveLength(4);
    expect(blockingFindingsOf(BLOCKING, units, SOLO)).toHaveLength(4);
    expect(blockingFindingsOf(BLOCKING, units, 'unknown-unit')).toHaveLength(4);
    expect(siblingScopeOf(units, I)).toBeNull();
  });

  it('s13 gate part: a part behind an integration unit gets own + sibling globs; integration, chain-only and solo units get none', () => {
    const state = fold();
    expect(gatePartOf(state, A)).toEqual({
      own: ['a/**'],
      siblings: [['b/**'], ['c/**']],
      foldCase: OWNERSHIP_FOLD_CASE,
    });
    expect(gatePartOf(state, I)).toBeNull();
    expect(gatePartOf(state, SOLO)).toBeNull();
    // Деление-цепочка без интеграции: отложенное некому судить — части под прежним судом.
    const chain = fold(false);
    expect(siblingScopeOf(chain.units, A)).not.toBeNull();
    expect(gatePartOf(chain, A)).toBeNull();
  });
});

describe('consequenceViewOf: the split as the judge of a red file sees it (go-m-01)', () => {
  const byId = (view: ReturnType<typeof consequenceViewOf>) =>
    Object.fromEntries((view?.mates ?? []).map((m) => [m.name, m]));

  it('order is transitive: a mate reachable by after is later, one this unit follows is earlier', () => {
    const view = consequenceViewOf(fold().units, B);
    expect(view?.own).toEqual(['b/**']);
    expect(byId(view).a?.relation).toBe('earlier');
    expect(byId(view).c?.relation).toBe('later');
    const first = consequenceViewOf(fold().units, A);
    expect(byId(first).c?.relation).toBe('later');
  });

  it('the integration unit is not a mate; it marks a mate as covered only when it waits on both', () => {
    const view = consequenceViewOf(fold().units, B);
    expect(Object.keys(byId(view))).toEqual(['a', 'c']);
    expect(byId(view).a?.integration).toBe(true);
    expect(byId(view).c?.integration).toBe(true);
    const bare = consequenceViewOf(fold(false).units, B);
    expect(byId(bare).a?.integration).toBe(false);
  });

  it('a unit without a split, the integration unit and an owner of everything get no view', () => {
    const units = fold().units;
    expect(consequenceViewOf(units, SOLO)).toBeNull();
    expect(consequenceViewOf(units, I)).toBeNull();
    expect(consequenceViewOf(units, 'unknown-unit')).toBeNull();
  });

  it('a mate of another repository is not a mate; a parallel mate (no after link) is parallel', () => {
    let state = fold();
    const other = newId();
    const par = newId();
    const add = (unitId: string, repoKey: string, seq: number) => {
      state = reduce(state, {
        v: 1,
        seq,
        at: seq,
        mono: seq,
        bootId: TASK,
        taskId: TASK,
        kind: 'unit.created',
        actor: 'core',
        data: {
          unitId,
          name: unitId === other ? 'other' : 'par',
          repoKey,
          branch: `b/${unitId}`,
          ownedPaths: ['x/**'],
          after: [],
          contract: false,
          splitId: SPLIT,
        },
      } as JournalLine);
    };
    add(other, 'r2', 100);
    add(par, 'r1', 101);
    const view = consequenceViewOf(state.units, B);
    expect(byId(view).other).toBeUndefined();
    expect(byId(view).par?.relation).toBe('parallel');
    // «Начата» — единица вышла из planned/blocked.
    expect(byId(view).par?.started).toBe(false);
  });

  it('what was handed over counts as the mate’s and the unit’s own paths, and drops out of the brief list', () => {
    let state = fold();
    state = reduce(state, {
      v: 1,
      seq: 200,
      at: 200,
      mono: 200,
      bootId: TASK,
      taskId: TASK,
      kind: 'unit.owned',
      actor: 'core',
      data: { unitId: B, paths: ['c/**'], from: [C], decisionId: newId() },
    } as JournalLine);
    const view = consequenceViewOf(state.units, B);
    expect(view?.own).toEqual(['b/**', 'c/**']);
    const brief = Object.fromEntries(
      siblingBriefOf(state.units, B).map((s) => [s.name, s.ownedPaths]),
    );
    // Маска `c/**` теперь своя у B: бриф не называет её и «своей», и «чужой».
    expect(brief.c).toEqual([]);
    expect(brief.a).toEqual(['a/**']);
    // Плановые пути соседа и требования по ним — прежние (`siblingScopeOf` не читает переданное).
    expect(siblingScopeOf(state.units, B)?.own).toEqual(['b/**']);
    expect(siblingScopeOf(state.units, B)?.siblings).toContainEqual(['c/**']);
  });
});

describe('ownedNowIn: a handed-over path is released while its former owner edits it (P216)', () => {
  const owned = (state: TaskFoldState, unitId: string, paths: string[], from: string[]) =>
    reduce(state, {
      v: 1,
      seq: 300,
      at: 300,
      mono: 300,
      bootId: TASK,
      taskId: TASK,
      kind: 'unit.owned',
      actor: 'core',
      data: { unitId, paths, from, decisionId: newId() },
    } as JournalLine);
  const inState = (state: TaskFoldState, unitId: string, unitState: string) => ({
    ...state.units,
    [unitId]: { ...state.units[unitId]!, state: unitState as never },
  });

  it('a later mate that is still planned or blocked: the hand-over stands; started in any way: released', () => {
    const state = owned(fold(), B, ['c/**'], [C]);
    for (const planned of ['planned', 'blocked'])
      expect(ownedNowIn(inState(state, C, planned), B)).toEqual(['b/**', 'c/**']);
    for (const started of ['running', 'ready-to-publish', 'published', 'answering', 'done'])
      expect(ownedNowIn(inState(state, C, started), B), started).toEqual(['b/**']);
    // Передача остаётся в свёртке: отпускает суд по ходу соседа, а не стирание строки.
    expect(state.units[B]?.handedOver?.map((h) => h.path)).toEqual(['c/**']);
  });

  it('an earlier mate: only working or answering edits its files; ready, published and done leave the hand-over', () => {
    const state = owned(fold(), C, ['a/**'], [A]);
    for (const idle of ['planned', 'ready-to-publish', 'published', 'done'])
      expect(ownedNowIn(inState(state, A, idle), C), idle).toEqual(['c/**', 'a/**']);
    for (const editing of ['running', 'answering'])
      expect(ownedNowIn(inState(state, A, editing), C), editing).toEqual(['c/**']);
  });

  it('only the paths of a mate that edits are released; the others handed in the same row stay by their own mates', () => {
    let state = owned(fold(), A, ['b/**'], [B]);
    state = reduce(state, {
      v: 1,
      seq: 301,
      at: 301,
      mono: 301,
      bootId: TASK,
      taskId: TASK,
      kind: 'unit.owned',
      actor: 'core',
      data: { unitId: A, paths: ['c/**'], from: [C], decisionId: newId() },
    } as JournalLine);
    const units = inState(state, C, 'running');
    expect(ownedNowIn(units, A)).toEqual(['a/**', 'b/**']);
  });

  it('the view and the brief follow: the released path is the mate’s again and is listed for the unit as foreign', () => {
    const state = owned(fold(), B, ['c/**'], [C]);
    const units = inState(state, C, 'running');
    const view = consequenceViewOf(units, B);
    expect(view?.own).toEqual(['b/**']);
    expect(view?.mates.find((m) => m.name === 'c')).toMatchObject({ started: true, editing: true });
    const brief = Object.fromEntries(siblingBriefOf(units, B).map((x) => [x.name, x.ownedPaths]));
    expect(brief.c).toEqual(['c/**']);
    // Без хода соседа — прежнее поведение.
    expect(consequenceViewOf(inState(state, C, 'planned'), B)?.own).toEqual(['b/**', 'c/**']);
  });

  it('a unit without hand-over, without a split or unknown gets its planned paths', () => {
    const units = fold().units;
    expect(ownedNowIn(units, B)).toEqual(['b/**']);
    expect(ownedNowIn(units, SOLO)).toEqual(['**']);
    expect(ownedNowIn(units, 'unknown-unit')).toEqual([]);
  });
});
