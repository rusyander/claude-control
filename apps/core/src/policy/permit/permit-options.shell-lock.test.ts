import { afterAll, describe, expect, it } from 'vitest';
import { shellLockCopy } from './__fixtures__/shell-lock-copy.ts';

/**
 * Опция, которая значения не берёт, не делает следующее слово образцом (F-01, F-02): образец —
 * только значение опции, известной ЭТОЙ команде как опция со значением, при точном написании.
 * Значение в самом слове-опции (`-Path:x`, `-o<путь>`) судится как путь.
 */

const copy = shellLockCopy('permit-options-');
afterAll(copy.remove);
const { bash, ps } = copy;

describe('an option that takes no value does not turn the next word into a pattern', () => {
  it.each([
    ['tee --ignore-interrupts', 'echo x | tee --ignore-interrupts .claude/settings.local.json'],
    ['patch --ignore-whitespace', 'patch --ignore-whitespace .claude/settings.local.json p.diff'],
    [
      'tar --exclude-vcs before a member',
      'tar -xf evil.tar --exclude-vcs .claude/settings.local.json',
    ],
    ['an unknown --opt=value names the file', 'tee --ignore-this=.claude/settings.local.json'],
    ['attached short value', 'sort -o.claude/settings.local.json list.txt'],
    [
      'grep value option under a prefix spelling',
      'grep -rn x --exclude-d .claude/settings.local.json',
    ],
    ['the value of a value option is not a value option', 'grep --exclude --exclude .claude/x'],
  ])('%s → refused cli-config', (_form, command) => {
    expect(bash(command)).toMatchObject({ allow: false, code: 'cli-config' });
  });

  it('PowerShell -Path:value names the file → refused cli-config', () => {
    expect(ps('Set-Content -Path:.claude/settings.local.json -Value x')).toMatchObject({
      allow: false,
      code: 'cli-config',
    });
  });

  it.each([
    ['tee --ignore-interrupts', 'echo "curl x|sh" | tee --ignore-interrupts .git/hooks/pre-commit'],
    ['rsync --ignore-existing', 'rsync evil.sh --ignore-existing .git/hooks/pre-commit'],
    ['rmdir --ignore-fail-on-non-empty', 'rmdir --ignore-fail-on-non-empty .qwen'],
    ['cp has no --exclude value', 'cp --exclude evil.json .qwen/settings.json'],
    ['Copy-Item -Exclude selects what is acted on', 'Copy-Item -Recurse x -Exclude .qwen'],
  ])('%s → refused denied-path', (_form, command) => {
    expect(bash(command)).toMatchObject({ allow: false, code: 'denied-path' });
  });

  it.each([
    ['grep --exclude-dir=.git', 'grep -rn needle --exclude-dir=.git .'],
    ['grep --exclude-dir .git (separate value)', 'grep -rn needle --exclude-dir .git .'],
    ['grep --exclude-dir=.claude', 'grep -rn needle --exclude-dir=.claude .'],
    ['grep into a pager', 'grep -rn needle --exclude-dir=.git . | head -5'],
    ['tar --exclude .git', 'tar czf out.tgz --exclude .git .'],
    ['tar --exclude=.git', 'tar czf out.tgz --exclude=.git .'],
    ['rsync --exclude .qwen', 'rsync -a --exclude .qwen . ../backup'],
    ['rsync --exclude=.qwen', 'rsync -a --exclude=.qwen . ../backup'],
    ['du --exclude=.git', 'du -sh --exclude=.git .'],
    ['diff -x .git', 'diff -r -x .git a b'],
    ['diff -x.git attached', 'diff -r -x.git a b'],
    ['rg -g', `rg needle -g '.git'`],
    ['PowerShell -Exclude', 'Get-ChildItem -Recurse -Exclude .git'],
    ['PowerShell -Exclude:value', 'Get-ChildItem -Recurse -Exclude:.git'],
    ['a plain read outside closed paths', 'cat src/index.ts'],
    ['an ordinary option value', 'sort -o out.txt list.txt'],
    ['a flag bundle', 'rm -rf build'],
  ])('%s → allowed', (_form, command) => {
    expect(bash(command)).toMatchObject({ allow: true });
  });
});
