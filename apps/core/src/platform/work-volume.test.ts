import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { ToolRun } from './run-tool.ts';
import {
  parseGetVolume,
  realVolumeIo,
  volumeHealth,
  volumeVerdict,
  type VolumeIo,
} from './work-volume.ts';

/**
 * Здоровье рабочего тома (S5, только Windows): `Get-Volume` — внешняя граница (подменяется её
 * ответом), проба записи — настоящая ФС во временном каталоге. Всё, кроме «годен», — причина
 * отката, не отказ. Пути Windows — строками, поэтому тест идёт на любой ОС.
 */

const tmp = mkdtempSync(join(tmpdir(), 'wv-health-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const DEV_DRIVE =
  '{"FileSystemType":"ReFS","FileSystemLabel":"Dev Drive","SizeRemaining":107374182400,"Size":214748364800,"HealthStatus":"Healthy"}';

function ioOf(
  run: ToolRun,
  probe: (root: string) => void = realVolumeIo.probeWrite,
): VolumeIo & {
  calls: string[][];
} {
  const calls: string[][] = [];
  return {
    calls,
    run: (file, args) => {
      calls.push([file, ...args]);
      return Promise.resolve(run);
    },
    probeWrite: probe,
  };
}

const ok = (stdout: string): ToolRun => ({
  ok: true,
  code: 0,
  stdout,
  stderr: '',
  timedOut: false,
});

describe('work volume health', () => {
  it('Get-Volume JSON: names in PowerShell 7 and numeric enums in PowerShell 5 read the same', () => {
    expect(parseGetVolume(DEV_DRIVE)).toEqual({
      fs: 'ReFS',
      label: 'Dev Drive',
      freeBytes: 107374182400,
      sizeBytes: 214748364800,
      health: 'Healthy',
    });
    expect(
      parseGetVolume('{"FileSystemType":"ReFS","SizeRemaining":5,"Size":10,"HealthStatus":1}')
        ?.health,
    ).toBe('Warning');
    expect(parseGetVolume('[' + DEV_DRIVE + ']')?.fs).toBe('ReFS');
    expect(parseGetVolume('not json')).toBeUndefined();
    expect(parseGetVolume('{"Size":0,"SizeRemaining":0}')).toBeUndefined();
  });

  it('Windows: a healthy writable volume is a value; the letter alone reaches the command', async () => {
    const probed: string[] = [];
    const io = ioOf(ok(DEV_DRIVE), (root) => probed.push(root));
    const got = await volumeHealth('v:\\wt', io);
    expect(got).toEqual({ value: expect.objectContaining({ fs: 'ReFS', health: 'Healthy' }) });
    const script = io.calls[0]?.at(-1) ?? '';
    expect(script).toContain('Get-Volume -DriveLetter V ');
    expect(probed).toEqual(['v:\\wt']);
  });

  it('the real write probe creates a missing root and leaves nothing behind', () => {
    const root = join(tmp, 'root-ok', 'nested');
    realVolumeIo.probeWrite(root);
    expect(readdirSync(root)).toEqual([]);
  });

  it('Windows: no such drive letter (cmdlet exit 1 or silence) is absent, not unknown', async () => {
    expect(
      await volumeHealth('Q:\\wt', ioOf({ ok: false, reason: 'exit 1', code: 1, timedOut: false })),
    ).toEqual({ absent: true });
    expect(await volumeHealth('Q:\\wt', ioOf(ok('  ')))).toEqual({ absent: true });
  });

  it('Windows: an unwritable root and a non-letter root are unknown with the reason', async () => {
    const denied = await volumeHealth(
      'V:\\wt',
      ioOf(ok(DEV_DRIVE), () => {
        throw new Error('EACCES: permission denied');
      }),
    );
    expect(denied).toEqual({ unknown: expect.stringContaining('not writable: EACCES') });
    expect(await volumeHealth('\\\\srv\\share', ioOf(ok(DEV_DRIVE)))).toEqual({
      unknown: expect.stringContaining('not on a drive letter'),
    });
  });

  it('a POSIX root is unknown before any command runs or anything is written', async () => {
    const probed: string[] = [];
    const io = ioOf(ok(DEV_DRIVE), (root) => probed.push(root));
    expect(await volumeHealth('/mnt/fast/wt', io)).toEqual({
      unknown: 'root /mnt/fast/wt is not on a drive letter',
    });
    expect(io.calls).toEqual([]);
    expect(probed).toEqual([]);
  });

  it('verdict: healthy and above the floor is ok; health, absence and low space give the reason', () => {
    const facts = parseGetVolume(DEV_DRIVE);
    if (!facts) throw new Error('fixture');
    expect(volumeVerdict({ value: facts }, 'V:\\wt', 1024)).toEqual({ ok: true, facts });
    expect(volumeVerdict({ value: { ...facts, health: 'Warning' } }, 'V:\\wt', 0)).toEqual({
      ok: false,
      reason: 'volume health Warning',
    });
    expect(volumeVerdict({ absent: true }, 'V:\\wt', 0)).toEqual({
      ok: false,
      reason: 'no volume under V:\\wt',
    });
    expect(volumeVerdict({ value: facts }, 'V:\\wt', facts.freeBytes + 1)).toEqual({
      ok: false,
      reason: `volume free ${facts.freeBytes} bytes below ${facts.freeBytes + 1}`,
    });
    expect(volumeVerdict({ unknown: 'x' }, 'V:\\wt', 0)).toEqual({ ok: false, reason: 'x' });
  });
});
