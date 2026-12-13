import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Fact } from '@agentdeck/contracts/core/facts';
import { afterAll, describe, expect, it } from 'vitest';
import type { VolumeFacts } from '../../platform/work-volume.ts';
import { workVolumeOf } from './config.ts';
import { createWorkVolume, NOT_WINDOWS, VOLUME_TEMP_DIR } from './state.ts';

/**
 * Решения рабочего тома (S5): настройка читается настоящим читателем настройки ядра с диска,
 * здоровье тома — внешняя граница (`Get-Volume`), подменённая фактом. Опт-ин: нет раздела или
 * `enabled: false` — прежние места; нездоровый, отсутствующий или малый том — тихий откат и одна
 * заметка на причину, без останова.
 */

const tmp = mkdtempSync(join(tmpdir(), 'wv-state-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

let n = 0;
function configWith(section: unknown): string {
  const path = join(tmp, `config-${(n += 1)}.json`);
  writeFileSync(path, JSON.stringify(section === undefined ? {} : { workVolume: section }));
  return path;
}

const ROOT = 'V:\\wt';
const MAIN = 'C:\\work\\shop';
const HEALTHY: Fact<VolumeFacts> = {
  value: { fs: 'ReFS', label: 'Dev Drive', freeBytes: 200e9, sizeBytes: 400e9, health: 'Healthy' },
};

function volumeOf(configPath: string, fact: Fact<VolumeFacts> = HEALTHY) {
  const notes: [string, Record<string, unknown>][] = [];
  let clock = 0;
  let calls = 0;
  const volume = createWorkVolume({
    configPath,
    os: 'win32',
    health: () => {
      calls += 1;
      return Promise.resolve(fact);
    },
    note: (event, data) => notes.push([event, data]),
    now: () => clock,
  });
  return {
    volume,
    notes,
    calls: () => calls,
    tick: (ms: number) => {
      clock += ms;
    },
  };
}

describe('work volume setting', () => {
  it('opt-in: no file, no section, disabled and a rejected section are all off with the reason', () => {
    expect(workVolumeOf(join(tmp, 'missing.json'))).toEqual({ off: 'no core config' });
    expect(workVolumeOf(configWith(undefined))).toEqual({ off: 'no workVolume section' });
    expect(workVolumeOf(configWith({ enabled: false, root: ROOT }))).toEqual({ off: 'disabled' });
    const rejected = workVolumeOf(configWith({ enabled: true, root: 'relative\\wt' }));
    expect('off' in rejected && rejected.off).toMatch(/root/);
  });

  it('on: copies and temp default to true; the stored section stays as written', () => {
    expect(workVolumeOf(configWith({ enabled: true, root: ROOT }))).toEqual({
      on: { root: ROOT, copies: true, temp: true },
    });
    expect(
      workVolumeOf(configWith({ enabled: true, root: ROOT, temp: false, minFreeBytes: 1024 })),
    ).toEqual({ on: { root: ROOT, copies: true, temp: false, minFreeBytes: 1024 } });
  });
});

describe('work volume decisions', () => {
  it('off: copies stay sibling and temp stays where it was, health is never asked', async () => {
    const v = volumeOf(configWith(undefined));
    expect(await v.volume.copyHolder(MAIN)).toEqual({ sibling: 'no workVolume section' });
    expect(v.volume.tempBase()).toBeUndefined();
    expect(v.calls()).toBe(0);
    expect(v.notes).toEqual([]);
  });

  it('healthy: the copy goes to the mirrored holder; temp base answers after the first verdict', async () => {
    const v = volumeOf(configWith({ enabled: true, root: ROOT }));
    expect(v.volume.tempBase()).toBeUndefined();
    await v.volume.refresh();
    expect(v.volume.tempBase()).toBe(join(ROOT, ...VOLUME_TEMP_DIR));
    const placed = await v.volume.copyHolder(MAIN);
    expect(placed).toEqual({
      holder: 'V:\\wt\\c\\work\\shop-worktrees',
      root: ROOT,
      threshold: expect.objectContaining({ minBytes: expect.any(Number) }),
    });
    expect(v.notes).toEqual([]);
  });

  it('copies:false and a repo already on the volume keep the sibling layout without a note', async () => {
    const off = volumeOf(configWith({ enabled: true, root: ROOT, copies: false }));
    expect(await off.volume.copyHolder(MAIN)).toEqual({ sibling: 'copies off' });
    const on = volumeOf(configWith({ enabled: true, root: ROOT }));
    expect(await on.volume.copyHolder('V:\\repos\\app')).toEqual({
      sibling: 'repository is on the volume or not a local path',
    });
    expect([...off.notes, ...on.notes]).toEqual([]);
  });

  it('absent or unhealthy volume: silent fallback, one note per new reason, never a stop', async () => {
    const v = volumeOf(configWith({ enabled: true, root: ROOT }), { absent: true });
    expect(await v.volume.copyHolder(MAIN)).toEqual({ fallback: `no volume under ${ROOT}` });
    expect(v.volume.tempBase()).toBeUndefined();
    expect(await v.volume.copyHolder(MAIN)).toEqual({ fallback: `no volume under ${ROOT}` });
    expect(v.notes).toEqual([
      ['work-volume.fallback', { root: ROOT, reason: `no volume under ${ROOT}` }],
    ]);
  });

  it('below minFreeBytes: fallback with the numbers in the note', async () => {
    const v = volumeOf(configWith({ enabled: true, root: ROOT, minFreeBytes: 300e9 }));
    expect(await v.volume.copyHolder(MAIN)).toEqual({
      fallback: `volume free ${200e9} bytes below ${300e9}`,
    });
    expect(v.notes).toHaveLength(1);
  });

  it('status for the panel: off, a rejected section as an issue, on with facts, floor and verdict', async () => {
    const off = await volumeOf(configWith({ enabled: false, root: ROOT })).volume.status();
    expect(off).toEqual({
      applicable: true,
      setting: { state: 'off' },
      volume: null,
      floorBytes: null,
      verdict: null,
    });
    const rejected = await volumeOf(configWith({ enabled: true, root: 'wt' })).volume.status();
    expect(rejected).toMatchObject({
      applicable: true,
      setting: { state: 'issue', reason: expect.stringMatching(/root/) },
    });
    const on = volumeOf(configWith({ enabled: true, root: ROOT, temp: false }));
    expect(await on.volume.status()).toEqual({
      applicable: true,
      setting: { state: 'on', root: ROOT, copies: true, temp: false },
      volume: HEALTHY.value,
      // Меньшее из 10 ГиБ и 5 % от 400 ГБ — та же мерка, что у решения о копии.
      floorBytes: 10 * 2 ** 30,
      verdict: { ok: true },
    });
    // Только чтение: заметку отката пишут решения, а не вид для панели.
    const low = volumeOf(configWith({ enabled: true, root: ROOT, minFreeBytes: 300e9 }));
    expect(await low.volume.status()).toMatchObject({
      applicable: true,
      verdict: { ok: false, reason: `volume free ${200e9} bytes below ${300e9}` },
    });
    expect(low.notes).toEqual([]);
  });

  it('off Windows an enabled section is inert: sibling copies, old temp, no measure, no note, «not applicable»', async () => {
    let measured = 0;
    const notes: string[] = [];
    for (const os of ['linux', 'darwin'] as const) {
      const volume = createWorkVolume({
        configPath: configWith({ enabled: true, root: '/mnt/fast/wt' }),
        os,
        health: () => {
          measured += 1;
          return Promise.resolve(HEALTHY);
        },
        note: (event) => notes.push(event),
      });
      await volume.refresh();
      expect(await volume.copyHolder('/home/u/work/app')).toEqual({ sibling: NOT_WINDOWS });
      expect(volume.tempBase()).toBeUndefined();
      expect(await volume.freshTempBase()).toBeUndefined();
      expect(await volume.status()).toEqual({ applicable: false });
    }
    expect(measured).toBe(0);
    expect(notes).toEqual([]);
  });

  it('health is cached for the TTL and re-measured after it', async () => {
    const v = volumeOf(configWith({ enabled: true, root: ROOT }));
    await v.volume.copyHolder(MAIN);
    await v.volume.copyHolder(MAIN);
    expect(v.calls()).toBe(1);
    v.tick(60_001);
    await v.volume.copyHolder(MAIN);
    expect(v.calls()).toBe(2);
  });
});
