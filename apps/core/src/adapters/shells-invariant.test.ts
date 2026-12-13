import { describe, expect, it } from 'vitest';
import type { ShellName } from './adapter.types.ts';
import { codexShells } from './codex/permission.ts';
import { cursorShells } from './cursor/permission.ts';
import { geminiShells } from './gemini/permission.ts';
import { gooseShells } from './goose/permission.ts';
import { kimiShells } from './kimi/permission.ts';
import { opencodeShells } from './opencode/permission.ts';
import { qwenShells } from './qwen/permission.ts';
import type { OsKind } from '../platform/os-kind.ts';

/**
 * Сузить чтение до одной bash может только переходник, чью оболочку доказывает описание
 * инструмента в снимке CLI (Claude Bash). Остальные CLI ни на одной ОС не возвращают ровно
 * `['bash']`, и никакой не возвращает пустой список: «не названа» — это `undefined`.
 */

const OSES: readonly OsKind[] = ['win32', 'linux', 'darwin'];
const WRAPPERS = ['git status', "/bin/bash -lc 'git status'", "pwsh -Command 'git status'"];

const FUNCTIONS: readonly (readonly [string, (os: OsKind) => readonly ShellName[] | undefined])[] =
  [
    ['codex', (os) => codexShells(WRAPPERS[0] as string, os)],
    ['codex wrapped in bash', (os) => codexShells(WRAPPERS[1] as string, os)],
    ['codex wrapped in pwsh', (os) => codexShells(WRAPPERS[2] as string, os)],
    ['opencode', opencodeShells],
    ['gemini', geminiShells],
    ['kimi', kimiShells],
    ['cursor', cursorShells],
    ['goose', gooseShells],
    ['qwen', qwenShells],
  ];

describe('adapter shells functions', () => {
  it.each(FUNCTIONS)('%s never narrows to bash alone and never returns an empty list', (_n, fn) => {
    for (const os of OSES) {
      const got = fn(os);
      expect(got === undefined || got.length > 0, os).toBe(true);
      expect(got && got.length === 1 && got[0] === 'bash', os).toBeFalsy();
    }
  });

  // Единственное сужение мимо Claude — обёртка pwsh у codex: оболочку доказывает сама строка одобрения.
  it('a named list keeps bash strong unless the line itself proves the shell', () => {
    for (const [name, fn] of FUNCTIONS) {
      const got = fn('win32');
      if (got && name !== 'codex wrapped in pwsh') expect(got, name).toContain('bash');
    }
  });
});
