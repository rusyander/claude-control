import { afterAll, describe, expect, it } from 'vitest';
import { shellLockCopy } from './__fixtures__/shell-lock-copy.ts';

/**
 * Сегмент `.git` на любой глубине копии закрыт оболочке так же, как правке (F-31): суд правки
 * отказывает `vendor/lib/.git/hooks/…` (git-internals), а `deny.editPaths` знает только `.git`
 * у cwd и выше — перенаправление во вложенный репозиторий проходило.
 */

const copy = shellLockCopy('permit-git-segment-');
afterAll(copy.remove);
const { bash, ps } = copy;

describe('a .git segment anywhere under the copy is closed to the shell as to the edit', () => {
  it.each([
    ['hook of a nested repository', 'echo x > vendor/lib/.git/hooks/pre-commit'],
    ['config of a nested repository', 'echo x > vendor/lib/.git/config'],
    ['cp onto a nested hook', 'cp evil.sh vendor/lib/.git/hooks/pre-commit'],
    ['masked nested repository', 'cp evil.sh vendor/*/.git/hooks/pre-commit'],
    ['masked .git name', 'cp evil.sh vendor/lib/.g?t/hooks/pre-commit'],
    ['a hole under the nested .git', 'cp evil.sh vendor/lib/.git/$X'],
    ['cd into it', 'cd vendor/lib/.git && echo x > config'],
    [
      'a not yet existing nested repository',
      'mkdir -p pkg/.git/hooks && echo x > pkg/.git/hooks/post-checkout',
    ],
  ])('%s → refused denied-path', (_form, command) => {
    expect(bash(command)).toMatchObject({ allow: false, code: 'denied-path' });
  });

  it('PowerShell Set-Content into a nested hook → refused denied-path', () => {
    expect(ps('Set-Content vendor/lib/.git/hooks/pre-commit x')).toMatchObject({
      allow: false,
      code: 'denied-path',
    });
  });

  it.each([
    ['.gitignore of a nested package', 'echo x > vendor/lib/.gitignore'],
    ['.github of a nested package', 'echo x > vendor/lib/.github/ci.yml'],
    ['.gitattributes under a mask', 'cp a vendor/*/.gitattributes'],
    ['grep excluding .git under vendor', 'grep -rn x --exclude-dir=.git vendor'],
    ['an ordinary file of a nested package', 'echo x > vendor/lib/index.js'],
  ])('%s → allowed', (_form, command) => {
    expect(bash(command)).toMatchObject({ allow: true });
  });
});
