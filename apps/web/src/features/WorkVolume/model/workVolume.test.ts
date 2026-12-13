import { describe, expect, it } from 'vitest';
import type { ConfigView } from '@agentdeck/contracts/core/config';
import { workVolumeStatusOf } from '@agentdeck/contracts/work-volume';
import { gib, isVolumeRoot, proposedRoot, setupSteps, withWorkVolume } from './workVolume';

/** Модель карточки «Рабочий том»: документ настройки, корень окна, команды Dev Drive. */

const view = (doc: ConfigView['doc']): ConfigView => ({
  doc,
  digest: 'd1',
  drift: null,
  issues: [],
});

describe('withWorkVolume', () => {
  it('turning on writes enabled + trimmed root and keeps the rest of the document and section', () => {
    const base = view({
      v: 1,
      proof: { captureTierInputs: true },
      workVolume: { enabled: false, root: 'V:\\old', temp: false },
    });
    const { doc, baseDigest } = withWorkVolume(base, { enabled: true, root: '  V:\\wt ' });
    expect(baseDigest).toBe('d1');
    expect(doc.proof).toEqual({ captureTierInputs: true });
    expect(doc.workVolume).toEqual({ enabled: true, root: 'V:\\wt', temp: false });
  });

  it('turning off keeps the root (copies laid before stay recognisable)', () => {
    const { doc } = withWorkVolume(view({ workVolume: { enabled: true, root: 'V:\\wt' } }), {
      enabled: false,
      root: 'V:\\wt',
    });
    expect(doc.workVolume).toEqual({ enabled: false, root: 'V:\\wt' });
  });
});

describe('isVolumeRoot / proposedRoot', () => {
  it('a full Windows path: drive letter and separator, at most 260 chars like the core schema', () => {
    expect(isVolumeRoot('V:\\wt')).toBe(true);
    expect(isVolumeRoot(' v:/wt ')).toBe(true);
    expect(isVolumeRoot('wt')).toBe(false);
    expect(isVolumeRoot('V:wt')).toBe(false);
    expect(isVolumeRoot('/mnt/agentdeck-dev/wt')).toBe(false);
    expect(isVolumeRoot('   ')).toBe(false);
    expect(isVolumeRoot(`V:\\${'a'.repeat(257)}`)).toBe(true);
    expect(isVolumeRoot(`V:\\${'a'.repeat(258)}`)).toBe(false);
  });

  it('the dialog opens with the section root first, then the OS default', () => {
    const off = workVolumeStatusOf({
      applicable: true,
      setting: { state: 'off' },
      volume: null,
      floorBytes: null,
      verdict: null,
    });
    expect(proposedRoot(off, view({ workVolume: { enabled: false, root: 'W:\\fast' } }))).toBe(
      'W:\\fast',
    );
    expect(proposedRoot(off, view({}))).toBe('V:\\wt');
  });
});

describe('setupSteps', () => {
  it('Dev Drive on ReFS with trust, the root created, the attach task, then the GUI path', () => {
    const steps = setupSteps('W:\\wt');
    expect(steps.map((step) => step.hint)).toEqual([
      'step_win32_create',
      'step_win32_attach',
      'step_win32_gui',
    ]);
    const create = steps[0]?.command ?? '';
    expect(create).toContain("$Letter = 'W'");
    expect(create).toContain('Format-Volume -DriveLetter $Letter -DevDrive -FileSystem ReFS');
    expect(create).toContain('fsutil devdrv trust');
    expect(create).toContain("-Path 'W:\\wt'");
    expect(steps[1]?.command).toContain(
      'Register-ScheduledTask -TaskName agentdeck-devdrive-attach',
    );
    expect(steps[2]?.command).toBeUndefined();
  });

  it('an empty root takes V and V:\\wt, as the creation hint does', () => {
    const create = setupSteps('  ')[0]?.command ?? '';
    expect(create).toContain("$Letter = 'V'");
    expect(create).toContain("-Path 'V:\\wt'");
  });
});

describe('gib', () => {
  it('one decimal under 10 GB, whole above; the separator follows the language', () => {
    expect(gib(5 * 2 ** 30, 'en')).toBe('5.0');
    expect(gib(5.5 * 2 ** 30, 'ru')).toBe('5,5');
    expect(gib(91.46 * 2 ** 30, 'en')).toBe('91.5');
  });
});
