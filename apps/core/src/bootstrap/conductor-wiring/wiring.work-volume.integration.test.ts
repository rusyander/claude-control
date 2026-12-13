import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Fact } from '@agentdeck/contracts/core/facts';
import { describe, expect, it } from 'vitest';
import { applyCleanup, decideCleanup } from '../../conductor/cleanup/cleanup.ts';
import { unitCopyOf } from '../../conductor/copy/index.ts';
import {
  git,
  installer,
  makeRepo,
  PROFILE,
  taskWithUnit,
} from '../../conductor/copy/__fixtures__/copy-harness.ts';
import { worktreeDirName } from '../../conductor/copy/location.ts';
import { readHumanLedger } from '../../conductor/human/ledger.ts';
import { tempDir } from '../../journal/__fixtures__/journal-harness.ts';
import { readJournalLines } from '../../journal/read-lines.ts';
import type { LiveTask } from '../../journal/resume.ts';
import { layoutOf } from '../../platform/core-home.ts';
import type { DiskSpace } from '../../platform/machine.types.ts';
import { samePath } from '../../platform/paths.ts';
import { copyWiring } from '../copy-wiring.ts';
import type { CopyPlacement } from '../work-volume/state.ts';
import type { ConductorWiringDeps } from './conductor-wiring.types.ts';
import { createWiringHooks } from './wiring.ts';

/**
 * Копия единицы на рабочем томе (S5) через настоящий старт единицы: настоящий git, настоящая
 * выкладка `copyWiring`, настоящий журнал. Подменены внешние границы — свободное место диска и
 * решение тома (`copyHolder`; путь каталога из настройки покрыт векторами и `state.test.ts`):
 * том годен — копия в каталоге тома; цель закреплена первой попыткой; мало места или том негоден —
 * соседняя раскладка и заметка, останова нет.
 */

const ROOMY: Fact<DiskSpace> = { value: { freeBytes: 500e9, totalBytes: 1e12 } };
const TINY: Fact<DiskSpace> = { value: { freeBytes: 1_000, totalBytes: 1e12 } };
const THRESHOLD = { minBytes: 10 * 2 ** 30, minFraction: 0.05 };

interface Stand {
  task: LiveTask;
  unitId: string;
  branch: string;
  repo: string;
  root: string;
  volumeRoot: string;
  holder: string;
  notes: [string, Record<string, unknown>][];
  measured: string[];
  install: ReturnType<typeof installer>;
}

async function stand(): Promise<Stand> {
  const { repo, base } = makeRepo();
  const { task, unitId, branch } = await taskWithUnit(repo, base);
  const root = tempDir('cwv-');
  const volumeRoot = join(root, 'volume');
  return {
    task,
    unitId,
    branch,
    repo,
    root,
    volumeRoot,
    holder: join(volumeRoot, 'x', 'proj-worktrees'),
    notes: [],
    measured: [],
    install: installer(),
  };
}

function hooksOf(
  s: Stand,
  placement: () => CopyPlacement,
  free: (path: string) => Fact<DiskSpace>,
  tempBase?: string,
) {
  const deps: ConductorWiringDeps = {
    registry: { live: (id: string) => (id === s.task.taskId ? s.task : undefined) } as never,
    layout: layoutOf(join(s.root, 'home')),
    verifier: {} as ConductorWiringDeps['verifier'],
    road: {} as ConductorWiringDeps['road'],
    note: (event, data) => s.notes.push([event, data]),
  };
  const copy = copyWiring({
    registry: deps.registry,
    layout: { logs: join(s.root, 'logs') },
    profileOf: async () => PROFILE,
    root: join(s.root, 'copies'),
    install: s.install.install,
    env: async () => ({ PATH: process.env.PATH ?? '' }),
    tempBase: async () => tempBase,
  });
  return createWiringHooks(deps, {
    copy,
    volume: { copyHolder: async () => placement(), freshTempBase: async () => tempBase },
    diskFree: async (path) => {
      s.measured.push(path);
      return free(path);
    },
  });
}

const ctxOf = (s: Stand) => ({
  taskId: s.task.taskId,
  unitId: s.unitId,
  repoKey: 'r1',
  copyDir: null,
});

function unitTo(s: Stand, event: string, from: string, to: string): void {
  s.task.append({
    kind: 'unit.transition',
    actor: 'core',
    unitId: s.unitId,
    data: { unitId: s.unitId, event, from, to },
  } as never);
}

function placedDir(s: Stand): string {
  const placed = unitCopyOf(s.task, s.unitId);
  if (!placed) throw new Error('no copy placed');
  return placed.dir;
}

describe('unit copy on the work volume (S5)', () => {
  it('healthy volume: the copy is laid under the volume holder; free space is measured on the volume root', async () => {
    const s = await stand();
    const h = hooksOf(
      s,
      () => ({ holder: s.holder, root: s.volumeRoot, threshold: THRESHOLD }),
      () => ROOMY,
    );
    const got = await h.onUnitStart!(ctxOf(s));
    expect(got.verdict).toEqual({ ok: true });
    const dir = placedDir(s);
    expect(samePath(dir, realpathSync.native(join(s.holder, worktreeDirName(s.branch))))).toBe(
      true,
    );
    expect(git(dir, 'branch', '--show-current')).toBe(s.branch);
    expect(existsSync(join(s.root, 'copies'))).toBe(false);
    expect(s.measured).toEqual([s.volumeRoot]);
    expect(s.notes.filter(([e]) => e === 'wiring.copy-root-fallback')).toEqual([]);
    s.task.close();
  });

  it('the first attempt pins the target: the volume switched off before a retry keeps the copy under the volume', async () => {
    const s = await stand();
    let placement: CopyPlacement = { holder: s.holder, root: s.volumeRoot, threshold: THRESHOLD };
    const h = hooksOf(
      s,
      () => placement,
      () => ROOMY,
    );
    // Первая попытка отказана: на месте копии чужой каталог (человек), цель уже в журнале.
    const target = join(s.holder, worktreeDirName(s.branch));
    mkdirSync(target, { recursive: true });
    writeFileSync(join(target, 'mine.txt'), 'human file\n');
    const first = await h.onUnitStart!(ctxOf(s));
    expect(first.verdict).toMatchObject({ ok: false, code: 'copy-create-failed' });
    expect(readFileSync(join(target, 'mine.txt'), 'utf8')).toBe('human file\n');
    // Том выключен, чужой каталог убран: повтор идёт в закреплённую цель, не к соседней раскладке.
    placement = { sibling: 'disabled' };
    rmSync(target, { recursive: true });
    const again = await h.onUnitStart!(ctxOf(s));
    expect(again.verdict).toEqual({ ok: true });
    expect(samePath(placedDir(s), realpathSync.native(target))).toBe(true);
    expect(existsSync(join(s.root, 'copies'))).toBe(false);
    s.task.close();
  });

  it('self-cleaning: the closed unit takes its copy off the volume, the task end takes its temp dir', async () => {
    const s = await stand();
    const base = join(s.volumeRoot, 'agentdeck', 'tmp');
    const h = hooksOf(
      s,
      () => ({ holder: s.holder, root: s.volumeRoot, threshold: THRESHOLD }),
      () => ROOMY,
      base,
    );
    expect((await h.onUnitStart!(ctxOf(s))).verdict).toEqual({ ok: true });
    const dir = placedDir(s);
    const temp = join(base, s.task.taskId);
    expect([existsSync(dir), existsSync(temp)]).toEqual([true, true]);
    const end = () => h.onUnitEnd!({ ...ctxOf(s), copyDir: dir });
    // Единица ещё в работе — копию на томе не трогают.
    unitTo(s, 'start', 'planned', 'running');
    await end();
    expect(existsSync(dir)).toBe(true);
    unitTo(s, 'close', 'running', 'closed');
    await end();
    expect(s.notes.filter(([e]) => e === 'wiring.copy-kept')).toEqual([]);
    expect(existsSync(dir)).toBe(false);
    expect(git(s.repo, 'worktree', 'list', '--porcelain')).not.toContain(`refs/heads/${s.branch}`);
    // Запись ресурса копии закрыта чтением назад.
    const rows = readJournalLines(s.task.dir, s.task.taskId).lines;
    const ridOf = (kind: string) =>
      rows.filter((l) => l.kind === kind).map((l) => (l.data as { rid?: string }).rid);
    const copyRid = rows.find(
      (l) => l.kind === 'resource.created' && (l.data as { kind?: string }).kind === 'copy',
    );
    expect(ridOf('resource.verified')).toContain((copyRid?.data as { rid?: string }).rid);
    // Каталог временных файлов задачи на томе снимает уборка конца задачи.
    const got = await applyCleanup(
      s.task,
      decideCleanup(readHumanLedger(s.task), { kind: 'task-end' }),
    );
    expect(got.verified.length).toBeGreaterThan(0);
    expect(existsSync(temp)).toBe(false);
    s.task.close();
  }, 120_000);

  it('low space on the volume: sibling layout, one fallback note, the repo disk is guarded as before', async () => {
    const s = await stand();
    const h = hooksOf(
      s,
      () => ({ holder: s.holder, root: s.volumeRoot, threshold: THRESHOLD }),
      (path) => (path === s.volumeRoot ? TINY : ROOMY),
    );
    const got = await h.onUnitStart!(ctxOf(s));
    expect(got.verdict).toEqual({ ok: true });
    expect(
      samePath(
        placedDir(s),
        realpathSync.native(join(s.root, 'copies', worktreeDirName(s.branch))),
      ),
    ).toBe(true);
    expect(existsSync(s.holder)).toBe(false);
    expect(s.measured).toEqual([s.volumeRoot, s.repo]);
    expect(s.notes.filter(([e]) => e === 'wiring.copy-root-fallback')).toEqual([
      [
        'wiring.copy-root-fallback',
        {
          taskId: s.task.taskId,
          unitId: s.unitId,
          reason: `volume free 1000 bytes below ${THRESHOLD.minBytes}`,
        },
      ],
    ]);
    s.task.close();
  });

  it('unhealthy volume: sibling layout and the volume reason in the note, never a stop', async () => {
    const s = await stand();
    const h = hooksOf(
      s,
      () => ({ fallback: 'no volume under V:\\wt' }),
      () => ROOMY,
    );
    const got = await h.onUnitStart!(ctxOf(s));
    expect(got.verdict).toEqual({ ok: true });
    expect(
      samePath(
        placedDir(s),
        realpathSync.native(join(s.root, 'copies', worktreeDirName(s.branch))),
      ),
    ).toBe(true);
    expect(s.measured).toEqual([s.repo]);
    expect(s.notes.map(([e, d]) => `${e}:${String(d.reason)}`)).toContain(
      'wiring.copy-root-fallback:no volume under V:\\wt',
    );
    s.task.close();
  });

  it('volume off: no note, sibling layout, the repo disk guard alone', async () => {
    const s = await stand();
    const h = hooksOf(
      s,
      () => ({ sibling: 'disabled' }),
      () => ROOMY,
    );
    expect((await h.onUnitStart!(ctxOf(s))).verdict).toEqual({ ok: true });
    expect(s.measured).toEqual([s.repo]);
    expect(s.notes.filter(([e]) => e === 'wiring.copy-root-fallback')).toEqual([]);
    s.task.close();
  });

  it('install runs with TEMP/TMP/TMPDIR under <temp base>/<task>/install; the task dir is a task-end tmpdir resource', async () => {
    const s = await stand();
    const base = join(s.volumeRoot, 'agentdeck', 'tmp');
    const h = hooksOf(
      s,
      () => ({ sibling: 'disabled' }),
      () => ROOMY,
      base,
    );
    expect((await h.onUnitStart!(ctxOf(s))).verdict).toEqual({ ok: true });
    const call = s.install.calls[0];
    if (!call) throw new Error('install did not run');
    const temp = join(base, s.task.taskId, 'install');
    expect([call.env.TEMP, call.env.TMP, call.env.TMPDIR]).toEqual([temp, temp, temp]);
    expect(existsSync(temp)).toBe(true);
    const rows = readJournalLines(s.task.dir, s.task.taskId).lines.filter(
      (l) => l.kind === 'resource.created' && (l.data as { kind?: string }).kind === 'tmpdir',
    );
    expect(rows.map((l) => l.data)).toEqual([
      expect.objectContaining({
        ref: join(base, s.task.taskId),
        release: 'task-end',
        owner: 'core',
      }),
    ]);
    s.task.close();
  });

  it('no temp base: install keeps the pinned environment, no tmpdir resource', async () => {
    const s = await stand();
    const h = hooksOf(
      s,
      () => ({ sibling: 'disabled' }),
      () => ROOMY,
    );
    expect((await h.onUnitStart!(ctxOf(s))).verdict).toEqual({ ok: true });
    const call = s.install.calls[0];
    if (!call) throw new Error('install did not run');
    expect(call.env.TEMP).toBeUndefined();
    expect(
      readJournalLines(s.task.dir, s.task.taskId).lines.some(
        (l) => l.kind === 'resource.created' && (l.data as { kind?: string }).kind === 'tmpdir',
      ),
    ).toBe(false);
    s.task.close();
  });
});
