import { afterAll, describe, expect, it } from 'vitest';
import { shellLockCopy } from './__fixtures__/shell-lock-copy.ts';
import type { PermitContext } from './permit.types.ts';

/**
 * Несводимая запись `deny.editPaths` (F-65) закрывает оболочке только команды, которые называют
 * путь: голая команда (`ls`, `git -v`) с долей сравнивать нечего. Сложить нельзя только запись
 * доли или устройства, а такие бывают только на Windows (`canonicalTarget` на POSIX путь не меняет).
 */

const copy = shellLockCopy('permit-unfoldable-');
afterAll(copy.remove);
const { bash, ctx } = copy;

describe.runIf(process.platform === 'win32')('an edit-denied entry that cannot be compared', () => {
  const foreign: PermitContext = {
    ...ctx,
    deny: { ...ctx.deny, editPaths: ['\\\\fileserver\\share\\x'] },
  };

  it.each([
    ['a bare command', 'ls'],
    ['a bare command with an option', 'git -v'],
    ['a bare chain', 'pwd && whoami'],
  ])('%s names no path → allowed', (_form, command) => {
    expect(bash(command, foreign)).toMatchObject({ allow: true });
  });

  // Подкоманду от операнда-пути по словам не отличить: `git status` судится как операнд.
  it.each([
    ['a redirect', 'echo x > out.txt'],
    ['an operand', 'ls src'],
    ['an option value', 'sort -o out.txt list.txt'],
    ['an inline option value', 'tee --output=out.txt'],
    ['a copy', 'cp a b'],
    ['a subcommand word', 'git status'],
  ])('%s may be the share → refused denied-path', (_form, command) => {
    expect(bash(command, foreign)).toMatchObject({ allow: false, code: 'denied-path' });
  });
});
