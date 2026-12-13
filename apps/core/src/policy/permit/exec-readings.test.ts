import { describe, expect, it } from 'vitest';
import type { PermissionAsk, ShellName } from '../../adapters/adapter.types.ts';
import { mapClaudePermission } from '../../adapters/claude/permission.ts';
import { mapQwenPermission } from '../../adapters/qwen/permission.ts';
import { execReadings } from './permit.ts';

/**
 * Какими оболочками читается строка `exec`. Оболочки называет переходник (`ask.shells`): инструмент
 * Bash у Claude — Git Bash, читается одним bash; одна `bash` — единственный случай без чужих
 * догадок. Всё остальное — сильные чтения названных оболочек плюс догадки остальных.
 */

const hand = (tool: string, shells?: readonly ShellName[]): PermissionAsk => ({
  action: 'exec',
  target: 'x',
  argv: ['x'],
  tool,
  display: 'x',
  ...(shells ? { shells } : {}),
});

describe('execReadings', () => {
  it.each([
    [
      'Claude Bash',
      mapClaudePermission({ tool: 'Bash', input: { command: 'ls' } }),
      { primary: 'bash', strong: ['bash'], foreign: false },
    ],
    [
      'Claude PowerShell',
      mapClaudePermission({ tool: 'PowerShell', input: { command: 'ls' } }),
      { primary: 'ps', strong: ['ps'], foreign: true },
    ],
    ['a hand-built Bash ask', hand('Bash'), { primary: 'bash', strong: ['bash'], foreign: true }],
    [
      'a hand-built PowerShell ask',
      hand('PowerShell'),
      { primary: 'ps', strong: ['ps'], foreign: true },
    ],
    [
      'Qwen on POSIX names no shell',
      mapQwenPermission({ tool: 'run_shell_command', input: { command: 'ls' } }, 'linux'),
      { primary: 'bash', strong: ['bash'], foreign: true },
    ],
    [
      'Qwen on Windows: cmd or Git Bash',
      mapQwenPermission({ tool: 'run_shell_command', input: { command: 'ls' } }, 'win32'),
      { primary: 'bash', strong: ['cmd', 'bash'], foreign: true },
    ],
    [
      'another tool proven PowerShell',
      hand('x', ['powershell']),
      { primary: 'ps', strong: ['ps'], foreign: true },
    ],
    [
      'the PowerShell tool proven bash',
      hand('PowerShell', ['bash']),
      { primary: 'bash', strong: ['bash'], foreign: false },
    ],
    [
      'PowerShell or bash',
      hand('x', ['powershell', 'bash']),
      { primary: 'bash', strong: ['ps', 'bash'], foreign: true },
    ],
    [
      'cmd or bash',
      hand('x', ['cmd', 'bash']),
      { primary: 'bash', strong: ['cmd', 'bash'], foreign: true },
    ],
    [
      'PowerShell, cmd or bash',
      hand('x', ['powershell', 'cmd', 'bash']),
      { primary: 'bash', strong: ['ps', 'cmd', 'bash'], foreign: true },
    ],
    [
      'PowerShell alone',
      hand('x', ['powershell']),
      { primary: 'ps', strong: ['ps'], foreign: true },
    ],
    ['cmd alone', hand('x', ['cmd']), { primary: 'bash', strong: ['cmd'], foreign: true }],
    [
      'an empty list is no list',
      hand('x', []),
      { primary: 'bash', strong: ['bash'], foreign: true },
    ],
    [
      'an empty list on the PowerShell tool',
      hand('PowerShell', []),
      { primary: 'ps', strong: ['ps'], foreign: true },
    ],
    [
      'PowerShell and cmd, no bash',
      hand('x', ['powershell', 'cmd']),
      { primary: 'ps', strong: ['ps', 'cmd'], foreign: true },
    ],
  ] as const)('%s', (_name, ask, expected) => {
    expect(execReadings(ask)).toEqual(expected);
  });
});
