import { existsSync, mkdirSync, mkdtempSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { WorkVolumeSection } from '@agentdeck/contracts/core/config';
import type { CoreWorkVolumeReply } from '@agentdeck/contracts/work-volume';
import { describe, expect, it } from 'vitest';
import {
  createWorkVolumeView,
  NO_WORK_VOLUME_VIEW,
  panelRunTemp,
  panelScopeOf,
  setWorkVolumeView,
  sweepPanelRunTemp,
  workVolumeStatus,
  workVolumeView,
  type WorkVolumeViewDeps,
} from './work-volume.ts';

/**
 * Вид рабочего тома панели (S6): узнавание копий по корню раздела (включён он или нет) и
 * размещение нового на томе только при включённом разделе, ответившем ядре, существующем корне и
 * месте не меньше порога. Граница подменяется только внешняя — ответ ядра, место на диске, время.
 */

const GiB = 2 ** 30;
const MAIN = 'C:\\work\\shop';
const ROOT = 'V:\\wt';

function viewOf(
  section: WorkVolumeSection | null | Error,
  over: Partial<WorkVolumeViewDeps> = {},
): ReturnType<typeof createWorkVolumeView> {
  return createWorkVolumeView({
    readSection: async () => {
      if (section instanceof Error) throw section;
      return section;
    },
    exists: () => true,
    space: () => ({ free: 100 * GiB, total: 1000 * GiB }),
    ...over,
  });
}

describe('work volume view: placement', () => {
  it('an enabled section with room places copies, temp and mutation copies under the root', async () => {
    const view = viewOf({ enabled: true, root: ROOT });
    await view.ready();
    expect(view.copyHolder(MAIN)).toBe('V:\\wt\\c\\work\\shop-worktrees');
    expect(view.tempRoot()).toBe(join(ROOT, 'agentdeck', 'tmp', 'panel'));
    expect(view.mutateRoot()).toBe(join(ROOT, 'agentdeck', 'mutate'));
  });

  it('nothing is placed before the first answer of the core (the sync reader never waits)', () => {
    const view = viewOf({ enabled: true, root: ROOT });
    expect(view.copyHolder(MAIN)).toBeUndefined();
    expect(view.tempRoot()).toBeUndefined();
  });

  it('a disabled section places nothing, yet its root still recognises copies laid before', async () => {
    const view = viewOf({ enabled: false, root: ROOT });
    await view.ready();
    expect(view.copyHolder(MAIN)).toBeUndefined();
    expect(view.tempRoot()).toBeUndefined();
    expect(view.mutateRoot()).toBeUndefined();
    expect(view.recognitionRoot()).toBe(ROOT);
    expect(view.logicalPath('V:\\wt\\c\\work\\shop-worktrees\\fix-x')).toBe(
      'C:\\work\\shop-worktrees\\fix-x',
    );
  });

  it('copies:false and temp:false switch off only their own half', async () => {
    const noCopies = viewOf({ enabled: true, root: ROOT, copies: false });
    await noCopies.ready();
    expect(noCopies.copyHolder(MAIN)).toBeUndefined();
    expect(noCopies.mutateRoot()).toBeUndefined();
    expect(noCopies.tempRoot()).toBe(join(ROOT, 'agentdeck', 'tmp', 'panel'));
    const noTemp = viewOf({ enabled: true, root: ROOT, temp: false });
    await noTemp.ready();
    expect(noTemp.tempRoot()).toBeUndefined();
    expect(noTemp.copyHolder(MAIN)).toBe('V:\\wt\\c\\work\\shop-worktrees');
  });

  it('a missing root, unread space or space below the floor falls back silently', async () => {
    const missing = viewOf({ enabled: true, root: ROOT }, { exists: () => false });
    await missing.ready();
    expect(missing.copyHolder(MAIN)).toBeUndefined();
    const unread = viewOf({ enabled: true, root: ROOT }, { space: () => undefined });
    await unread.ready();
    expect(unread.tempRoot()).toBeUndefined();
    const low = viewOf(
      { enabled: true, root: ROOT, minFreeBytes: 5 * GiB },
      { space: () => ({ free: 5 * GiB - 1, total: 1000 * GiB }) },
    );
    await low.ready();
    expect(low.copyHolder(MAIN)).toBeUndefined();
    const exact = viewOf(
      { enabled: true, root: ROOT, minFreeBytes: 5 * GiB },
      { space: () => ({ free: 5 * GiB, total: 1000 * GiB }) },
    );
    await exact.ready();
    expect(exact.copyHolder(MAIN)).toBe('V:\\wt\\c\\work\\shop-worktrees');
  });

  it('the default floor is the smaller of 10 GiB and 5 % of the volume', async () => {
    // 100 GiB → 5 % = 5 GiB; 6 GiB free is enough, 4 GiB is not.
    const small = (free: number) =>
      viewOf({ enabled: true, root: ROOT }, { space: () => ({ free, total: 100 * GiB }) });
    const enough = small(6 * GiB);
    await enough.ready();
    expect(enough.tempRoot()).toBeDefined();
    const short = small(4 * GiB);
    await short.ready();
    expect(short.tempRoot()).toBeUndefined();
    // 1000 GiB → 10 GiB cap; 11 GiB free is enough although 5 % would be 50 GiB.
    const big = viewOf(
      { enabled: true, root: ROOT },
      { space: () => ({ free: 11 * GiB, total: 1000 * GiB }) },
    );
    await big.ready();
    expect(big.tempRoot()).toBeDefined();
  });

  it('an unreachable core stops placement but keeps the last known root for recognition', async () => {
    let answer: WorkVolumeSection | Error = { enabled: true, root: ROOT };
    let clock = 0;
    const view = createWorkVolumeView({
      readSection: async () => {
        if (answer instanceof Error) throw answer;
        return answer;
      },
      exists: () => true,
      space: () => ({ free: 100 * GiB, total: 1000 * GiB }),
      now: () => clock,
      ttlMs: 1000,
    });
    await view.ready();
    expect(view.copyHolder(MAIN)).toBeDefined();
    answer = new Error('core down');
    clock = 1000;
    await view.ready();
    expect(view.copyHolder(MAIN)).toBeUndefined();
    expect(view.recognitionRoot()).toBe(ROOT);
  });

  it('a fresh answer is reused inside the TTL and re-read after it', async () => {
    let reads = 0;
    let clock = 0;
    const view = createWorkVolumeView({
      readSection: async () => {
        reads += 1;
        return { enabled: true, root: ROOT };
      },
      exists: () => true,
      space: () => ({ free: 100 * GiB, total: 1000 * GiB }),
      now: () => clock,
      ttlMs: 1000,
    });
    await view.ready();
    await view.ready();
    view.tempRoot();
    expect(reads).toBe(1);
    clock = 1000;
    await view.ready();
    expect(reads).toBe(2);
  });

  it('no section at all: nothing placed, nothing recognised, paths kept as they are', async () => {
    const view = viewOf(null);
    await view.ready();
    expect(view.recognitionRoot()).toBeUndefined();
    expect(view.copyHolder(MAIN)).toBeUndefined();
    expect(view.logicalPath('V:\\wt\\c\\work\\shop-worktrees\\fix-x')).toBe(
      'V:\\wt\\c\\work\\shop-worktrees\\fix-x',
    );
  });
});

describe('panel run temp', () => {
  it('on a usable volume: TEMP/TMP/TMPDIR = <volume>/agentdeck/tmp/panel/<run>, release removes it', async () => {
    const root = mkdtempSync(join(tmpdir(), 'wv-panel-'));
    const view = viewOf({ enabled: true, root });
    await view.ready();
    const temp = panelRunTemp('run-1', view);
    const want = join(root, 'agentdeck', 'tmp', 'panel', 'run-1');
    expect(temp.env).toEqual({ TEMP: want, TMP: want, TMPDIR: want });
    expect(existsSync(want)).toBe(true);
    temp.release();
    expect(existsSync(want)).toBe(false);
  });

  it('without a usable volume the env is left alone', async () => {
    const view = viewOf({ enabled: false, root: ROOT });
    await view.ready();
    const temp = panelRunTemp('run-2', view);
    expect(temp.env).toEqual({});
    expect(() => temp.release()).not.toThrow();
  });

  it('a panel scope puts the run under <base>/<scope>/<run>, one scope per data dir', async () => {
    const root = mkdtempSync(join(tmpdir(), 'wv-scope-'));
    const view = viewOf({ enabled: true, root });
    await view.ready();
    const scope = panelScopeOf('C:\\Users\\u\\AppData\\agentdeck');
    expect(scope).toMatch(/^[0-9a-f]{12}$/);
    expect(panelScopeOf('c:\\users\\u\\appdata\\agentdeck')).toBe(scope);
    expect(panelScopeOf('C:\\Users\\u\\AppData\\agentdeck-copy')).not.toBe(scope);
    const temp = panelRunTemp('e2e-1', view, scope);
    expect(temp.env.TEMP).toBe(join(root, 'agentdeck', 'tmp', 'panel', scope, 'e2e-1'));
    temp.release();
  });
});

describe('panel run temp sweep', () => {
  const DAY = 24 * 60 * 60 * 1000;

  /** Каталог прогона с заданным возрастом (mtime) относительно `now`. */
  function runDir(path: string, now: number, ageMs: number): string {
    mkdirSync(path, { recursive: true });
    writeFileSync(join(path, 'f.txt'), 'x');
    const at = new Date(now - ageMs);
    utimesSync(path, at, at);
    return path;
  }

  it('removes only this panel’s and unscoped run dirs older than a day', async () => {
    const root = mkdtempSync(join(tmpdir(), 'wv-sweep-'));
    const view = viewOf({ enabled: false, root });
    const appData = join(root, 'appdata');
    const base = join(root, 'agentdeck', 'tmp', 'panel');
    const now = Date.now();
    const mine = join(base, panelScopeOf(appData));
    const foreign = join(base, panelScopeOf(join(root, 'other-appdata')));
    const oldMine = runDir(join(mine, 'mutation-a'), now, 2 * DAY);
    const freshMine = runDir(join(mine, 'e2e-b'), now, 60 * 1000);
    const oldForeign = runDir(join(foreign, 'e2e-c'), now, 2 * DAY);
    const oldUnscoped = runDir(join(base, 'e2e-d'), now, 2 * DAY);
    const oldOtherName = runDir(join(base, 'keep-me'), now, 2 * DAY);
    const swept = await sweepPanelRunTemp(appData, view, { now });
    expect(swept).toBe(2);
    expect(existsSync(oldMine)).toBe(false);
    expect(existsSync(oldUnscoped)).toBe(false);
    expect(existsSync(freshMine)).toBe(true);
    expect(existsSync(oldForeign)).toBe(true);
    expect(existsSync(oldOtherName)).toBe(true);
  });

  it('no known root or no panel dir yet: nothing to sweep, no throw', async () => {
    const none = viewOf(null);
    expect(await sweepPanelRunTemp('C:\\appdata', none)).toBe(0);
    const empty = viewOf({ enabled: true, root: mkdtempSync(join(tmpdir(), 'wv-empty-')) });
    expect(await sweepPanelRunTemp('C:\\appdata', empty)).toBe(0);
  });
});

describe('work volume status for the settings card', () => {
  const facts = {
    fs: 'ReFS',
    label: 'Dev',
    freeBytes: 90 * GiB,
    sizeBytes: 100 * GiB,
    health: 'Healthy',
  };
  type Applicable = Extract<CoreWorkVolumeReply, { applicable: true }>;
  const reply = (over: Partial<Applicable>): Applicable => ({
    applicable: true,
    setting: { state: 'off' },
    volume: null,
    floorBytes: null,
    verdict: null,
    ...over,
  });

  it('an unreachable core reads as core-down with its reason and the default root', async () => {
    const status = await workVolumeStatus(async () => {
      throw new Error('core is not running');
    }, 'win32');
    expect(status).toMatchObject({
      state: 'core-down',
      reason: 'core is not running',
      defaultRoot: 'V:\\wt',
      root: null,
    });
  });

  it('off Windows the card is told the setting is not needed, and the core is never asked', async () => {
    let asked = 0;
    for (const platform of ['linux', 'darwin']) {
      const status = await workVolumeStatus(async () => {
        asked += 1;
        return reply({});
      }, platform);
      expect(status).toMatchObject({ state: 'not-needed', root: null, reason: null });
    }
    expect(asked).toBe(0);
    // Ядро Windows, ответившее «не применимо», — та же карточка.
    expect(await workVolumeStatus(async () => ({ applicable: false }), 'win32')).toMatchObject({
      state: 'not-needed',
    });
  });

  it('off Windows the shared panel view never asks the core and places nothing', async () => {
    setWorkVolumeView(undefined);
    try {
      const view = workVolumeView('linux');
      // Тот самый пустой вид, а не читающий ядро: без ядра на машине теста их выводы совпадают.
      expect(view).toBe(NO_WORK_VOLUME_VIEW);
      await view.ready();
      expect(view.recognitionRoot()).toBeUndefined();
      expect(view.tempRoot()).toBeUndefined();
      expect(view.copyHolder('/home/u/work/app')).toBeUndefined();
      expect(view.logicalPath('/mnt/fast/wt/x')).toBe('/mnt/fast/wt/x');
      expect(panelRunTemp('run-x', view).env).toEqual({});
      setWorkVolumeView(undefined);
      expect(workVolumeView('win32')).not.toBe(NO_WORK_VOLUME_VIEW);
    } finally {
      setWorkVolumeView(undefined);
    }
  });

  it('off and issue carry no root; issue carries the core reason', async () => {
    expect(await workVolumeStatus(async () => reply({}), 'win32')).toMatchObject({
      state: 'off',
      root: null,
      reason: null,
      defaultRoot: 'V:\\wt',
    });
    const issue = await workVolumeStatus(
      async () => reply({ setting: { state: 'issue', reason: 'root: not absolute' } }),
      'win32',
    );
    expect(issue).toMatchObject({ state: 'issue', reason: 'root: not absolute' });
  });

  it('on + ok verdict is ready with the volume facts; a refusal is fallback with its reason', async () => {
    const on = { state: 'on' as const, root: ROOT, copies: true, temp: false };
    const ready = await workVolumeStatus(
      async () => reply({ setting: on, volume: facts, floorBytes: 5 * GiB, verdict: { ok: true } }),
      'win32',
    );
    expect(ready).toMatchObject({
      state: 'ready',
      root: ROOT,
      temp: false,
      volume: facts,
      floorBytes: 5 * GiB,
    });
    const fallback = await workVolumeStatus(
      async () =>
        reply({ setting: on, volume: facts, verdict: { ok: false, reason: 'low space' } }),
      'win32',
    );
    expect(fallback).toMatchObject({ state: 'fallback', reason: 'low space', root: ROOT });
  });
});
