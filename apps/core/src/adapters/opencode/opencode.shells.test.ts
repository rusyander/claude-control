import { describe, expect, it } from 'vitest';
import { mapOpencodePermission, opencodeShells } from './permission.ts';

/**
 * opencode на Windows исполняет `bash` через PowerShell (проба 02.11); bash остаётся сильным
 * чтением. Вне Windows оболочка не названа.
 */

describe('opencodeShells', () => {
  it.each([
    ['win32', ['powershell', 'bash']],
    ['linux', undefined],
    ['darwin', undefined],
  ] as const)('%s', (os, expected) => {
    expect(opencodeShells(os)).toEqual(expected);
  });

  it('the mapper spreads the shells only when named', () => {
    const call = { tool: 'bash', input: { command: 'git status' } };
    expect(mapOpencodePermission(call, 'win32')).toMatchObject({ shells: ['powershell', 'bash'] });
    expect(mapOpencodePermission(call, 'linux')).not.toHaveProperty('shells');
  });
});
