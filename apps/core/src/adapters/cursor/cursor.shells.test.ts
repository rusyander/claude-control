import { describe, expect, it } from 'vitest';
import { cursorShells, mapCursorPermission } from './permission.ts';

/** Оболочка Cursor на Windows не доказана: читаются PowerShell, cmd и bash. Вне Windows — не названа. */

describe('cursorShells', () => {
  it.each([
    ['win32', ['powershell', 'cmd', 'bash']],
    ['linux', undefined],
    ['darwin', undefined],
  ] as const)('%s', (os, expected) => {
    expect(cursorShells(os)).toEqual(expected);
  });

  it('the mapper spreads the shells only when named', () => {
    const call = { tool: 'Shell', input: { command: 'git status' } };
    expect(mapCursorPermission(call, 'win32')).toMatchObject({
      shells: ['powershell', 'cmd', 'bash'],
    });
    expect(mapCursorPermission(call, 'linux')).not.toHaveProperty('shells');
  });
});
