import { describe, expect, it } from 'vitest';
import { geminiShells, mapGeminiPermission } from './permission.ts';

/** Оболочка Gemini на Windows не доказана: читаются PowerShell, cmd и bash. Вне Windows — не названа. */

describe('geminiShells', () => {
  it.each([
    ['win32', ['powershell', 'cmd', 'bash']],
    ['linux', undefined],
    ['darwin', undefined],
  ] as const)('%s', (os, expected) => {
    expect(geminiShells(os)).toEqual(expected);
  });

  it('the mapper spreads the shells only when named', () => {
    const call = { tool: 'run_shell_command', input: { command: 'git status' } };
    expect(mapGeminiPermission(call, 'win32')).toMatchObject({
      shells: ['powershell', 'cmd', 'bash'],
    });
    expect(mapGeminiPermission(call, 'linux')).not.toHaveProperty('shells');
  });
});
