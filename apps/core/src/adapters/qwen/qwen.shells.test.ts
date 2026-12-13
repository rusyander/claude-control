import { describe, expect, it } from 'vitest';
import { mapQwenPermission, qwenShells } from './permission.ts';

/**
 * Qwen на Windows: cmd, а в среде с `MSYSTEM`/`TERM` — Git Bash; PowerShell не запускает. Вне
 * Windows оболочка не названа.
 */

describe('qwenShells', () => {
  it.each([
    ['win32', ['cmd', 'bash']],
    ['linux', undefined],
    ['darwin', undefined],
  ] as const)('%s', (os, expected) => {
    expect(qwenShells(os)).toEqual(expected);
  });

  it('the mapper spreads the shells for both shell tools only when named', () => {
    for (const tool of ['run_shell_command', 'monitor']) {
      const call = { tool, input: { command: 'git status' } };
      expect(mapQwenPermission(call, 'win32'), tool).toMatchObject({ shells: ['cmd', 'bash'] });
      expect(mapQwenPermission(call, 'linux'), tool).not.toHaveProperty('shells');
    }
  });
});
