import { describe, expect, it } from 'vitest';
import { gooseShells, mapGoosePermission } from './permission.ts';

/** Оболочка Goose на Windows не доказана: читаются PowerShell, cmd и bash. Вне Windows — не названа. */

describe('gooseShells', () => {
  it.each([
    ['win32', ['powershell', 'cmd', 'bash']],
    ['linux', undefined],
    ['darwin', undefined],
  ] as const)('%s', (os, expected) => {
    expect(gooseShells(os)).toEqual(expected);
  });

  it('the mapper spreads the shells only when named', () => {
    const call = { tool: 'shell', input: { command: 'git status' } };
    expect(mapGoosePermission(call, 'win32')).toMatchObject({
      shells: ['powershell', 'cmd', 'bash'],
    });
    expect(mapGoosePermission(call, 'linux')).not.toHaveProperty('shells');
  });
});
