import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { backendGuardLookup, sameGuard, unionGuard } from './backend-guard.ts';

/**
 * Читатель защиты бэкенда проекта (`.claude/backend-guard.json`) для суда права ядра: где ищется
 * файл (копия, подъём до `.git` и мимо корня подмодуля, мимо дома человека, исходный репозиторий),
 * как объединяются найденные, что значит кривой файл и что правка между двумя вызовами видна сразу.
 * Каждый корень — во временном каталоге с `.git` сверху: поиск не уходит выше теста.
 */

const made: string[] = [];
afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** Временный каталог-граница с `.git`: подъём из-под него дальше не идёт. */
function sandbox(): string {
  const dir = mkdtempSync(join(tmpdir(), 'bg-lookup-'));
  made.push(dir);
  mkdirSync(join(dir, '.git'));
  return dir;
}

function guardFile(root: string, body: string): string {
  mkdirSync(join(root, '.claude'), { recursive: true });
  const file = join(root, '.claude', 'backend-guard.json');
  writeFileSync(file, body);
  return file;
}

function dir(...parts: string[]): string {
  const path = join(...parts);
  mkdirSync(path, { recursive: true });
  return path;
}

/** Настройки, как их отдаёт чтение: метки и выключенные — отсортированы, без повторов. */
const cfg = (prodMarkers: string[], disabled: string[] = []) => ({ prodMarkers, disabled });

const NO_HOME = join(tmpdir(), 'no-such-home-for-guard-lookup');

describe('backendGuardLookup', () => {
  it('finds the guard file in the copy root', () => {
    const repo = sandbox();
    guardFile(repo, JSON.stringify({ prodMarkers: ['db.prod.internal'] }));
    const lookup = backendGuardLookup([repo], NO_HOME);
    expect(lookup.read()).toEqual(cfg(['db.prod.internal']));
    expect(lookup.problem).toBeUndefined();
  });

  it('walks up from a subfolder of the project to the guard file', () => {
    const repo = sandbox();
    guardFile(repo, JSON.stringify({ prodMarkers: ['p.internal'] }));
    const lookup = backendGuardLookup([dir(repo, 'apps', 'api')], NO_HOME);
    expect(lookup.read()).toEqual(cfg(['p.internal']));
  });

  it('stops at the first directory holding .git: a guard file above the repository is not used', () => {
    const outer = sandbox();
    guardFile(outer, JSON.stringify({ prodMarkers: ['outer'] }));
    const repo = dir(outer, 'repo');
    mkdirSync(join(repo, '.git'));
    expect(backendGuardLookup([dir(repo, 'src')], NO_HOME).read()).toBeNull();
  });

  it('W2: a submodule root (.git file into .git/modules) does not stop the walk: the superproject guard is united in', () => {
    const outer = sandbox();
    guardFile(outer, JSON.stringify({ prodMarkers: ['outer.internal'] }));
    const sub = dir(outer, 'libs', 'sub');
    writeFileSync(join(sub, '.git'), 'gitdir: ../../.git/modules/libs/sub\n');
    expect(backendGuardLookup([dir(sub, 'src')], NO_HOME).read()).toEqual(cfg(['outer.internal']));
    guardFile(sub, JSON.stringify({ prodMarkers: ['sub.internal'], disabled: ['sql-drop'] }));
    // Объединение: метки обоих, выключенное — только то, что выключено в обоих.
    expect(backendGuardLookup([sub], NO_HOME).read()).toEqual(
      cfg(['outer.internal', 'sub.internal']),
    );
  });

  it('W2: a git worktree root (.git file into .git/worktrees) still stops the walk', () => {
    const outer = sandbox();
    guardFile(outer, JSON.stringify({ prodMarkers: ['outer'] }));
    const wt = dir(outer, 'wt');
    writeFileSync(join(wt, '.git'), 'gitdir: C:/repo/.git/worktrees/wt\n');
    expect(backendGuardLookup([wt], NO_HOME).read()).toBeNull();
  });

  it('never reads the user home itself: ~/.claude is the CLI config, not a project', () => {
    const top = sandbox();
    const home = dir(top, 'home');
    guardFile(home, JSON.stringify({ prodMarkers: ['home'] }));
    expect(backendGuardLookup([dir(home, 'scratch')], home).read()).toBeNull();
    // Проект под домом со своим файлом — читается.
    const project = dir(home, 'project');
    guardFile(project, JSON.stringify({ prodMarkers: ['project'] }));
    mkdirSync(join(project, '.git'));
    expect(backendGuardLookup([project], home).read()).toEqual(cfg(['project']));
  });

  it('W1: the copy and the source repository are united — a committed {} in the copy does not drop the human markers of the source', () => {
    const copy = sandbox();
    const source = sandbox();
    guardFile(source, JSON.stringify({ prodMarkers: ['src.internal'], disabled: ['sql-drop'] }));
    const lookup = backendGuardLookup([copy, source], NO_HOME);
    expect(lookup.read()).toEqual(cfg(['src.internal'], ['sql-drop']));
    guardFile(copy, JSON.stringify({}));
    expect(lookup.read()).toEqual(cfg(['src.internal']));
    guardFile(copy, JSON.stringify({ prodMarkers: ['copy.internal'], disabled: ['sql-drop'] }));
    expect(lookup.read()).toEqual(cfg(['copy.internal', 'src.internal'], ['sql-drop']));
  });

  it('no guard file anywhere and no roots: null, nothing to judge', () => {
    expect(backendGuardLookup([sandbox(), undefined], NO_HOME).read()).toBeNull();
    expect(backendGuardLookup([], NO_HOME).read()).toBeNull();
  });

  it('a malformed file still turns the guard on as {} and names the problem', () => {
    const repo = sandbox();
    const file = guardFile(repo, '{ not json');
    const lookup = backendGuardLookup([repo], NO_HOME);
    expect(lookup.read()).toEqual(cfg([]));
    expect(lookup.problem).toContain(file);
    const array = sandbox();
    guardFile(array, '[1, 2]');
    const arrayLookup = backendGuardLookup([array], NO_HOME);
    expect(arrayLookup.read()).toEqual(cfg([]));
    expect(arrayLookup.problem).toMatch(/not a JSON object/);
  });

  it('re-reads on every call: an edit between two reads is seen, a removed file turns the guard off', () => {
    const repo = sandbox();
    const lookup = backendGuardLookup([repo], NO_HOME);
    expect(lookup.read()).toBeNull();
    const file = guardFile(repo, JSON.stringify({ prodMarkers: ['a'] }));
    expect(lookup.read()).toEqual(cfg(['a']));
    writeFileSync(file, JSON.stringify({ prodMarkers: ['b'], disabled: ['sql-drop'] }));
    expect(lookup.read()).toEqual(cfg(['b'], ['sql-drop']));
    rmSync(file);
    expect(lookup.read()).toBeNull();
  });
});

describe('unionGuard / sameGuard', () => {
  it('the union is stricter than each side: all markers, only what both disabled; null is no side', () => {
    expect(unionGuard(null, null)).toBeNull();
    expect(unionGuard({ prodMarkers: ['b', 'a', 'a'] }, null)).toEqual(cfg(['a', 'b']));
    expect(
      unionGuard(
        { prodMarkers: ['a'], disabled: ['sql-drop', 'infra-change'] },
        { prodMarkers: ['b'], disabled: ['sql-drop'], lang: 'en' },
      ),
    ).toEqual({ ...cfg(['a', 'b'], ['sql-drop']), lang: 'en' });
  });

  it('sameGuard compares the normal form: order and repeats do not matter, a marker does', () => {
    expect(
      sameGuard({ prodMarkers: ['b', 'a'] }, { prodMarkers: ['a', 'b', 'a'], disabled: [] }),
    ).toBe(true);
    expect(sameGuard({ prodMarkers: ['a'] }, { prodMarkers: ['a', 'c'] })).toBe(false);
    expect(sameGuard(null, null)).toBe(true);
    expect(sameGuard(null, {})).toBe(false);
  });
});
