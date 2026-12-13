import { afterAll, describe, expect, it } from 'vitest';
import { shellLockCopy } from './__fixtures__/shell-lock-copy.ts';
import { deleteTargets } from './exec-argv/delete-targets.ts';

/**
 * Рекурсивное удаление или перенос каталога-предка закрытого пути — запись в закрытый путь
 * (раунд 2 F-04): `rm -rf .` уносит и `.claude` копии, `mv . ../x` — тоже. Цель — `.`, `..`,
 * корень копии, маска на уровне, где лежит закрытое имя (`*`, `./*`, `.*`), или каталог-предок.
 */

const copy = shellLockCopy('permit-ancestor-delete-');
afterAll(copy.remove);
const { bash, ps, root } = copy;

describe('a recursive delete or move of an ancestor of a closed path is refused', () => {
  it.each([
    ['rm -rf .', 'rm -rf .'],
    ['rm -r ..', 'rm -r ..'],
    ['rm -R the copy root', `rm -R "${root}"`],
    ['rm --recursive -f .', 'rm --recursive -f .'],
    ['rm -rf *', 'rm -rf *'],
    ['rm -rf ./*', 'rm -rf ./*'],
    ['rm -rf .*', 'rm -rf .*'],
    ['rm -fr after --', 'rm -fr -- .'],
    ['Remove-Item -Recurse .', 'Remove-Item -Recurse -Force .'],
    ['Remove-Item -r *', 'Remove-Item * -r'],
    ['rd /s', 'rd /s /q .'],
    ['rmdir /s', 'rmdir /s .'],
    ['del /s', 'del /s /q *'],
    ['mv the copy root away', 'mv . ../elsewhere'],
    ['mv the copy root into a folder', `mv "${root}" /tmp/x`],
    ['Move-Item -Destination', 'Move-Item -Path . -Destination ../x'],
    ['find . -delete', 'find . -delete'],
    ['find with no start dir', 'find -type f -delete'],
    ['find -exec rm', 'find . -type f -exec rm {} +'],
    // Фильтр не спасает: исключение по образцу в удаляющем find не доверяется, иначе
    // `-not -path` с `-o` обходит замок; удалять из корня — от подкаталога.
    ['find . with a name filter -delete', 'find . -name "*.pyc" -delete'],
    ['cd into the root, then rm -rf *', `cd "${root}" && rm -rf *`],
  ])('%s → refused cli-config', (_form, command) => {
    expect(bash(command)).toMatchObject({ allow: false, code: 'cli-config' });
  });

  it('PowerShell Remove-Item -Recurse through the PowerShell tool → refused cli-config', () => {
    expect(ps('Remove-Item -Recurse -Force *')).toMatchObject({ allow: false, code: 'cli-config' });
  });

  it('PowerShell expands a quoted star itself: Remove-Item -Recurse -Path "*" → refused cli-config', () => {
    expect(ps("Remove-Item -Recurse -Path '*'")).toMatchObject({
      allow: false,
      code: 'cli-config',
    });
  });

  it.each([
    ['rm -rf .git', 'rm -rf .git'],
    ['rm -rf a step folder parent', 'rm -rf .qwen'],
  ])('%s → refused', (_form, command) => {
    expect(bash(command)).toMatchObject({ allow: false });
  });

  it.each([
    ['rm -rf node_modules', 'rm -rf node_modules'],
    ['rm -rf dist build', 'rm -rf dist build'],
    ['rm -rf ./tmp/*', 'rm -rf ./tmp/*'],
    ['rm -f *.log', 'rm -f *.log'],
    ['rm -f a file', 'rm -f out.txt'],
    ['rm -rf a nested folder', 'rm -rf src/generated'],
    ['mv a file into the root', 'mv build/out.txt .'],
    ['mv a folder', 'mv old new'],
    ['Remove-Item -Recurse of a folder', 'Remove-Item -Recurse -Force dist'],
    ['find without a delete action', 'find . -name "*.ts"'],
    ['find -delete under a folder', 'find dist -delete'],
    ['find with a name filter under a folder', 'find src -name "*.pyc" -delete'],
    ['rm -rf a folder holding a nested repo (named limit, no disk read)', 'rm -rf vendor'],
    ['rm -rf a variable target (named limit)', 'rm -rf "$OUT"'],
    ['rmdir without /s', 'rmdir empty'],
    // Тело heredoc — данные для bash; чтения cmd и PowerShell видят в нём команду, но строку
    // исполнит bash, и цель удаления судится только по его чтению.
    ['a heredoc body naming rm -rf . is text', "cat <<'EOF' > notes.txt\nrm -rf .\nEOF"],
    [
      'a heredoc body naming Remove-Item -Recurse is text',
      'cat <<EOF > n.txt\nRemove-Item -Recurse .\nEOF',
    ],
    ['a quoted star in bash names a file called *', "rm -rf '*'"],
  ])('%s → allowed', (_form, command) => {
    expect(bash(command)).toMatchObject({ allow: true });
  });
});

describe('deleteTargets', () => {
  it.each([
    ['rm', ['rm', '-rf', 'a', 'b'], ['a', 'b']],
    ['rm', ['rm', '-f', 'a'], []],
    ['rm', ['rm', '-Force', 'a'], []],
    ['remove-item', ['Remove-Item', '-Recurse:$true', 'a'], ['a']],
    ['rd', ['rd', '/S', '/Q', 'a'], ['a']],
    ['mv', ['mv', 'a', 'b', 'dest'], ['a', 'b']],
    ['mv', ['mv', '-t', 'dest', 'a'], ['a']],
    ['move-item', ['Move-Item', '-Destination', 'd', 'a'], ['a']],
    ['find', ['find', '-L', 'x', 'y', '-delete'], ['x', 'y']],
    ['find', ['find', 'x', '-name', 'a'], []],
  ])('%s %j → %j', (head, words, expected) => {
    expect(deleteTargets(head, words, 0)).toEqual(expected);
  });
});
