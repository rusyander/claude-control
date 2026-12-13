import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { SOLO_UNIT, tempDir } from '../../journal/__fixtures__/journal-harness.ts';
import type { LiveTask } from '../../journal/resume.ts';
import { newId } from '../../lib/ids/uuidv7.ts';
import { git, installer, makeRepo, taskWithUnit, wiring } from './__fixtures__/copy-harness.ts';
import { pinnedBaseOf, unitCopyOf } from './index.ts';

/**
 * Основа копии единицы после нескольких предшественников того же репозитория (настоящий прогон
 * be-m-01f: кусок «после всех трёх» вырос от ветки одного последнего и не увидел правок двух
 * других). Параллельные головы сливаются в одну основу; цепочка — основа та голова, что несёт
 * остальные, без лишнего коммита слияния; закрытый предшественник не сливается; несливаемые
 * головы — копии нет, файлы названы.
 */

function addUnit(task: LiveTask, after: string[]): string {
  const unitId = newId();
  task.append({
    kind: 'unit.created',
    actor: 'core',
    unitId,
    data: {
      unitId,
      repoKey: 'r1',
      branch: `agentdeck/${unitId.slice(-8)}`,
      ownedPaths: [],
      ...SOLO_UNIT,
      after,
    },
  });
  return unitId;
}

async function commitIn(
  w: ReturnType<typeof wiring>,
  task: LiveTask,
  unitId: string,
  file: string,
  text: string,
): Promise<string> {
  expect('value' in (await w.prepare(task.taskId, unitId))).toBe(true);
  const dir = unitCopyOf(task, unitId)!.dir;
  writeFileSync(join(dir, file), text);
  git(dir, 'add', file);
  git(dir, 'commit', '-qm', `unit ${file}`);
  return git(dir, 'rev-parse', 'HEAD');
}

function close(task: LiveTask, unitId: string): void {
  task.append({
    kind: 'unit.transition',
    actor: 'core',
    unitId,
    data: { unitId, event: 'close', from: 'planned', to: 'closed' },
  });
}

async function parallelPair(shared: boolean) {
  const { repo, base } = makeRepo({ 'iface.ts': 'export interface Api {}\n' });
  const { task, unitId: a } = await taskWithUnit(repo, base);
  const b = addUnit(task, []);
  const w = wiring(task, tempDir('cp-merge-'), installer().install);
  const aHead = await commitIn(w, task, a, shared ? 'iface.ts' : 'go.ts', 'go = 1\n');
  const bHead = await commitIn(w, task, b, shared ? 'iface.ts' : 'migration.sql', 'drop = 2\n');
  return { task, w, a, b, aHead, bHead };
}

describe('copy base after several same-repo predecessors (be-m-01f)', () => {
  it('two parallel predecessors → the copy grows from the merge of both heads and holds both edits', async () => {
    const { task, w, a, b, aHead, bHead } = await parallelPair(false);
    const sweep = addUnit(task, [a, b]);
    expect('value' in (await w.prepare(task.taskId, sweep))).toBe(true);
    const dir = unitCopyOf(task, sweep)!.dir;
    expect(readFileSync(join(dir, 'go.ts'), 'utf8')).toBe('go = 1\n');
    expect(readFileSync(join(dir, 'migration.sql'), 'utf8')).toBe('drop = 2\n');
    const parents = git(dir, 'rev-list', '--parents', '-n', '1', 'HEAD').split(' ').slice(1);
    expect(parents).toEqual([aHead, bHead]);
    expect(pinnedBaseOf(task, sweep)).toBe(git(dir, 'rev-parse', 'HEAD'));
    task.close();
  }, 120_000);

  it('a chain among the predecessors → the copy grows from the head that holds the others, no merge commit', async () => {
    const { repo, base } = makeRepo();
    const { task, unitId: a } = await taskWithUnit(repo, base);
    const w = wiring(task, tempDir('cp-merge-'), installer().install);
    await commitIn(w, task, a, 'go.ts', 'go = 1\n');
    const b = addUnit(task, [a]);
    const bHead = await commitIn(w, task, b, 'migration.sql', 'drop = 2\n');
    // Порядок `after` не тот, что у цепочки: голова, несущая остальные, — не последняя в списке.
    const sweep = addUnit(task, [b, a]);
    expect('value' in (await w.prepare(task.taskId, sweep))).toBe(true);
    const dir = unitCopyOf(task, sweep)!.dir;
    expect(git(dir, 'rev-parse', 'HEAD')).toBe(bHead);
    expect(pinnedBaseOf(task, sweep)).toBe(bHead);
    task.close();
  }, 120_000);

  it('two predecessors that committed nothing → the copy grows from their common head, no merge commit', async () => {
    const { repo, base } = makeRepo();
    const { task, unitId: a } = await taskWithUnit(repo, base);
    const b = addUnit(task, []);
    const w = wiring(task, tempDir('cp-merge-'), installer().install);
    expect('value' in (await w.prepare(task.taskId, a))).toBe(true);
    expect('value' in (await w.prepare(task.taskId, b))).toBe(true);
    const sweep = addUnit(task, [a, b]);
    expect('value' in (await w.prepare(task.taskId, sweep))).toBe(true);
    expect(git(unitCopyOf(task, sweep)!.dir, 'rev-parse', 'HEAD')).toBe(base);
    task.close();
  }, 120_000);

  it('a closed predecessor is not merged: the copy grows from the open one', async () => {
    const { task, w, a, b, aHead } = await parallelPair(false);
    close(task, b);
    const sweep = addUnit(task, [a, b]);
    expect('value' in (await w.prepare(task.taskId, sweep))).toBe(true);
    const dir = unitCopyOf(task, sweep)!.dir;
    expect(git(dir, 'rev-parse', 'HEAD')).toBe(aHead);
    task.close();
  }, 120_000);

  it('predecessor heads that do not merge → no copy, the reason names the file and both branches', async () => {
    const { task, w, a, b } = await parallelPair(true);
    const sweep = addUnit(task, [a, b]);
    const got = await w.prepare(task.taskId, sweep);
    expect('value' in got && got.value.decision.verdict).toBe('failed');
    expect(unitCopyOf(task, sweep)).toBeUndefined();
    const reason = JSON.stringify(got);
    expect(reason).toContain('iface.ts');
    expect(reason).toContain(task.state.units[a]!.branch);
    expect(reason).toContain(task.state.units[b]!.branch);
    task.close();
  }, 120_000);
});
