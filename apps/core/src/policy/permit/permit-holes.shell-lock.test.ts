import { afterAll, describe, expect, it } from 'vitest';
import { shellLockCopy } from './__fixtures__/shell-lock-copy.ts';

/**
 * Цель записи с дырой (F-03) на настоящей дороге: цель перенаправления судится при любой голове
 * команды (`echo`, `printf`, `:`, без команды); дыра — по буквальной части (закрытое имя или файл
 * настроек после дыры) и по маске сразу под закрытым каталогом или его предком.
 */

const copy = shellLockCopy('permit-holes-');
afterAll(copy.remove);
const { bash, root } = copy;

describe('a write target with a hole is judged whatever the head command', () => {
  it.each([
    ['echo into a masked .claude', 'echo x > .clau*/settings.local.json'],
    ['printf into a masked .claude', 'printf x > .clau*/settings.local.json'],
    ['the colon builtin', ': > .clau*/settings.local.json'],
    ['no command at all', '> .clau*/settings.local.json'],
    ['a variable before .claude', 'echo x > $D/.claude/settings.local.json'],
    ['a variable inside the name', 'echo x > .clau$X/settings.local.json'],
    ['a variable before a settings file', 'echo x > $D/settings.local.json'],
    ['an unknown cwd, then a settings file', 'cd $X && echo x > settings.local.json'],
    ['an unknown cwd, then cp onto a settings file', 'cd $X && cp evil.json settings.local.json'],
    ['a variable before hooks', 'echo x > $D/hooks/pre-commit'],
    ['the literal copy root before a hole', `cp evil.json "${root}/$X/settings.local.json"`],
    ['the literal copy root, then a hole', `cp evil.json "${root}/$X"`],
    ['a glob directly under the copy root', 'rm -rf ./*'],
    ['a dot glob directly under the copy root', 'rm -rf ./.*'],
    ['a glob directly under .claude', 'rm -f .claude/*'],
    ['a here-doc into a masked target', 'cat <<EOF > .clau*/settings.local.json\nx\nEOF'],
    ['tee onto a masked target', 'echo x | tee .clau*/settings.local.json'],
  ])('%s → refused', (_form, command) => {
    expect(bash(command)).toMatchObject({ allow: false });
  });

  it.each([
    ['echo into a masked .claude', 'echo x > .clau*/settings.local.json'],
    ['a variable before .claude', 'echo x > $D/.claude/settings.local.json'],
    ['the literal copy root before a hole', `cp evil.json "${root}/$X/settings.local.json"`],
  ])('%s → cli-config', (_form, command) => {
    expect(bash(command)).toMatchObject({ allow: false, code: 'cli-config' });
  });

  it.each([
    ['echo into a masked .qwen', 'echo x > .qw*/settings.json'],
    ['echo into a masked .git', 'echo x > .g?t/hooks/pre-commit'],
    ['a variable before .git', 'echo x > $D/.git/hooks/pre-commit'],
    ['a variable before .qwen', 'echo x > $D/.qwen/settings.json'],
  ])('%s → refused denied-path', (_form, command) => {
    expect(bash(command)).toMatchObject({ allow: false, code: 'denied-path' });
  });

  it.each([
    ['an ordinary redirect', 'echo x > out.txt'],
    ['a glob with a literal suffix', 'rm -f ./*.tmp'],
    ['a glob under an ordinary folder', 'rm -rf build/*'],
    ['a masked word echo only prints', 'echo .clau*'],
    ['a variable target the judge cannot see into', 'echo x > "$OUT"'],
    ['a loop over a glob', 'for f in *.log; do rm "$f"; done'],
    ['a variable before an ordinary file', 'echo x > $D/notes.md'],
    ['a variable before an ordinary folder', 'echo x > $D/src/settings.json'],
    ['an unknown cwd, then an ordinary file', 'cd $X && echo x > out.txt'],
    ['an unknown cwd, then a nested path', 'cd $X && cat src/hooks/use-x.ts'],
    ['stderr to /dev/null', 'ls src 2>/dev/null'],
    ['a plain read outside closed paths', 'cat src/index.ts'],
    ['grep excluding .git', 'grep -rn needle --exclude-dir=.git .'],
    ['find excluding .git', `find . -name '*.ts' -not -path './.git/*'`],
  ])('%s → allowed', (_form, command) => {
    expect(bash(command)).toMatchObject({ allow: true });
  });
});
