import { describe, expect, it } from 'vitest';
import { kimiShells, mapKimiPermission } from './permission.ts';

/** Оболочка Kimi на Windows не доказана: читаются PowerShell, cmd и bash. Вне Windows — не названа. */

describe('kimiShells', () => {
  it.each([
    ['win32', ['powershell', 'cmd', 'bash']],
    ['linux', undefined],
    ['darwin', undefined],
  ] as const)('%s', (os, expected) => {
    expect(kimiShells(os)).toEqual(expected);
  });

  it('the mapper spreads the shells only when named', () => {
    const call = { tool: 'Bash', input: { command: 'git status' } };
    expect(mapKimiPermission(call, 'win32')).toMatchObject({
      shells: ['powershell', 'cmd', 'bash'],
    });
    expect(mapKimiPermission(call, 'linux')).not.toHaveProperty('shells');
  });
});
