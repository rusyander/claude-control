import { describe, expect, it } from 'vitest';
import type { OsKind } from '../../platform/os-kind.ts';
import { codexShells, mapCodexPermission } from './permission.ts';

/**
 * Какие оболочки могут получить команду Codex. Обёртка в одобрении называет оболочку точно
 * (`"…\pwsh.exe" -Command '…'` на Windows, `/bin/bash -lc '…'` на POSIX); без обёртки решает
 * платформа. Функция чистая, `os` — параметр: таблица идёт на любой машине.
 */

const PWSH = `"C:\\Program Files\\PowerShell\\7\\pwsh.exe" -Command 'git status'`;
const WINPS = `powershell.exe -Command 'git status'`;
const BASH = "/bin/bash -lc 'git status'";
const SH = "sh -c 'git status'";
const BARE = 'git status';
const OSES: readonly OsKind[] = ['win32', 'linux', 'darwin'];

describe('codexShells', () => {
  it.each([
    ['a pwsh wrapper', PWSH],
    ['a powershell.exe wrapper', WINPS],
  ])('%s: proven PowerShell alone, on every OS', (_form, command) => {
    for (const os of OSES) expect(codexShells(command, os), os).toEqual(['powershell']);
  });

  it.each([
    ['a bash wrapper', BASH],
    ['a sh wrapper', SH],
  ])('%s: not named, on every OS', (_form, command) => {
    for (const os of OSES) expect(codexShells(command, os), os).toBeUndefined();
  });

  it('no wrapper: the platform decides, Windows runs PowerShell, unproven, bash stays strong', () => {
    expect(codexShells(BARE, 'win32')).toEqual(['powershell', 'bash']);
    expect(codexShells(BARE, 'linux')).toBeUndefined();
    expect(codexShells(BARE, 'darwin')).toBeUndefined();
  });
});

describe('mapCodexPermission shells', () => {
  it('a Windows ask carries the shells, a POSIX ask carries none', () => {
    const call = { tool: 'Bash', input: { command: BARE } };
    expect(mapCodexPermission(call, 'win32')).toMatchObject({ shells: ['powershell', 'bash'] });
    expect(mapCodexPermission(call, 'linux')).not.toHaveProperty('shells');
  });

  it('the wrapper names PowerShell even where the platform would not', () => {
    const call = { tool: 'Bash', input: { command: PWSH } };
    expect(mapCodexPermission(call, 'linux')).toMatchObject({ shells: ['powershell'] });
  });
});
