import { describe, expect, it } from 'vitest';
import { parseCmd, parsePowerShell } from './foreign.ts';

/**
 * Разбор cmd и PowerShell помечает команду, чей вывод уходит в трубу (`pipeOut`), — по пометке
 * судья делает образец `-Filter`/`-Include`/`find` целью записи (F-05). Судья берёт объединение
 * трёх чтений строки, и труба `|` та же у bash: через `decidePermit` пометка чужого разбора не
 * видна, её убирают — отказ не меняется. Поэтому проверяется сам разбор.
 *
 * @covers policy/permit/exec-argv/foreign.ts
 */

describe('cmd and PowerShell parses flag a command whose output is piped on', () => {
  it.each([
    ['PowerShell', parsePowerShell, 'Get-ChildItem -Filter .claude | Remove-Item -Recurse'],
    ['cmd', parseCmd, 'dir /b .claude | findstr x'],
  ])('%s: the left side of a pipe gets pipeOut, the reader does not', (_dialect, parse, text) => {
    const { commands } = parse(text);
    expect(commands).toHaveLength(2);
    expect(commands[0]?.pipeOut).toBe(true);
    expect(commands[1]?.stdin).toEqual({ kind: 'pipe' });
    expect(commands[1]?.pipeOut).toBeUndefined();
  });

  it.each([
    ['PowerShell', parsePowerShell, 'Get-ChildItem -Filter .claude; Remove-Item x'],
    ['cmd', parseCmd, 'dir /b .claude & del x'],
  ])('%s: a command separated by ; or & is not flagged', (_dialect, parse, text) => {
    const { commands } = parse(text);
    expect(commands).toHaveLength(2);
    expect(commands.map((c) => c.pipeOut)).toEqual([undefined, undefined]);
  });
});
