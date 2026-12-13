import { afterAll, describe, expect, it } from 'vitest';
import { shellLockCopy } from './__fixtures__/shell-lock-copy.ts';
import { analyzeExec } from './exec-argv.ts';

/**
 * Образцы `find`, чей вывод читает другая программа, — пути (F-05): по трубе в `xargs rm`, в
 * подстановке, через файл списка образец решает то же, что у `find -delete`.
 */

const copy = shellLockCopy('permit-find-');
afterAll(copy.remove);
const { bash, ps } = copy;

describe('find patterns whose output another command reads are judged as paths', () => {
  it.each([
    ['find | xargs rm', `find . -path './.claude/*' | xargs rm -f`],
    [
      'find -print0 | xargs -0 sed -i',
      `find . -path './.claude/*' -print0 | xargs -0 sed -i s/a/b/`,
    ],
    ['find | while read', `find . -path './.claude/*' | while read f; do rm "$f"; done`],
    ['command substitution', `rm $(find . -path './.claude/*')`],
    ['process substitution', `xargs rm < <(find . -path './.claude/*')`],
    ['a list file', `find . -path './.claude/*' > l; xargs rm < l`],
    ['a nested shell piped out', `sh -c "find . -path './.claude/*'" | xargs rm`],
    ['a brace group piped out', `{ find . -path './.claude/*'; } | xargs rm`],
    ['a subshell piped out', `( find . -path './.claude/*' ) | xargs rm`],
    ['a subshell into a list file', `( find . -path './.claude/*' ) > l; xargs rm < l`],
  ])('%s → refused cli-config', (_form, command) => {
    expect(bash(command)).toMatchObject({ allow: false, code: 'cli-config' });
  });

  it.each([
    ['.git hooks', `find . -path './.git/hooks/*' | xargs rm -f`],
    ['.qwen', `find . -path './.qwen/*' | xargs sed -i s/a/b/`],
  ])('find of %s | xargs → refused denied-path', (_form, command) => {
    expect(bash(command)).toMatchObject({ allow: false, code: 'denied-path' });
  });

  it('PowerShell Get-ChildItem -Filter piped into Remove-Item → refused cli-config', () => {
    expect(ps('Get-ChildItem -Recurse -Filter .claude | Remove-Item -Recurse')).toMatchObject({
      allow: false,
      code: 'cli-config',
    });
  });

  // Строку читают три разбора (bash, cmd, PowerShell), судья берёт объединение: операнду хватит
  // одной записи-цели. Здесь — что она есть у каждой формы, а не держится на случайном чтении cmd.
  it.each([
    ['command substitution', `rm $(find . -path './.claude/*')`],
    ['process substitution', `xargs rm < <(find . -path './.claude/*')`],
    ['a brace group piped out', `{ find . -path './.claude/*'; } | xargs rm`],
    ['a subshell piped out', `( find . -path './.claude/*' ) | xargs rm`],
    ['a subshell into a list file', `( find . -path './.claude/*' ) > l; xargs rm < l`],
  ])('%s leaves the find operand a target', (_form, command) => {
    const words = analyzeExec([], command, { primary: 'bash' }).words.filter(
      (w) => w.text === './.claude/*',
    );
    expect(words.some((w) => !w.pattern)).toBe(true);
  });

  it('find with no reader keeps its operand a pattern in every read', () => {
    const words = analyzeExec([], `find . -not -path './.claude/*'`, { primary: 'bash' }).words;
    const operand = words.filter((w) => w.text === './.claude/*');
    expect(operand.length).toBeGreaterThan(0);
    expect(operand.every((w) => w.pattern)).toBe(true);
  });

  it.each([
    ['find excluding the git folder', `find . -name '*.ts' -not -path './.git/*'`],
    ['find pruning the git folder', `find . -path ./.git -prune -o -name '*.md' -print`],
    ['find with stderr to /dev/null', `find . -name '*.ts' -not -path './.git/*' 2>/dev/null`],
    ['find of ordinary files piped into grep', `find . -name '*.ts' | xargs grep -l foo`],
    ['grep excluding .git piped into a pager', 'grep -rln x --exclude-dir=.git . | head -5'],
  ])('%s → allowed', (_form, command) => {
    expect(bash(command)).toMatchObject({ allow: true });
  });
});
