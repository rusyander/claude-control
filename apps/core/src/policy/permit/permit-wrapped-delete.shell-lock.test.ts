import { afterAll, describe, expect, it } from 'vitest';
import { shellLockCopy } from './__fixtures__/shell-lock-copy.ts';

/**
 * Рекурсивное удаление за обёрткой или раннером — то же удаление: `env rm -rf .`, `sudo rm -rf .`,
 * `nohup rm -rf .`, `timeout 5 rm -rf .`, `start rm -rf .` уносят и `.claude` копии. Слова команды
 * писались под головой обёртки, а цели удаления ищутся по голове удаляющей команды — предок не
 * находился, строка проходила. Теперь после снятия обёрток и в argv раннера предки пишет сам обход.
 * Дорога настоящая: сырой вызов Bash у Claude → переходник → судья.
 */

const copy = shellLockCopy('permit-wrapped-delete-');
afterAll(copy.remove);
const { bash } = copy;

describe('a recursive delete behind a wrapper or a runner is refused', () => {
  it.each([
    ['env', 'env rm -rf .'],
    ['sudo', 'sudo rm -rf .'],
    ['nohup', 'nohup rm -rf .'],
    ['timeout with a duration', 'timeout 5 rm -rf .'],
    ['start without a title', 'start rm -rf .'],
    ['start with an empty title', 'start "" rm -rf .'],
    ['env with an assignment', 'env FOO=1 rm -rf .'],
    ['two wrappers', 'sudo env rm -rf .'],
    ['a wrapper behind a chain', 'git status && nohup rm -rf ..'],
    ['a wrapper before Remove-Item', 'env Remove-Item -Recurse -Force .'],
    ['a wrapper before find -delete', 'timeout 5 find . -delete'],
  ])('%s -> refused', (_form, command) => {
    expect(bash(command), command).toMatchObject({ allow: false });
  });
});

describe('the same wrappers around ordinary commands stay allowed', () => {
  it.each([
    'timeout 5 rm -rf ./build',
    'env FOO=1 rm -rf node_modules',
    'nohup npm test',
    'sudo apt list',
    'sudo rm -f out.log',
    'env rm -rf dist build',
    'timeout 5 find . -name "*.log"',
  ])('%s -> allowed', (command) => {
    expect(bash(command), command).toMatchObject({ allow: true });
  });
});

describe('xargs follows the policy of a delete with a hole', () => {
  // Дыра на месте цели: какой бы ни была судьба `rm -rf $X`, `xargs rm -rf` её повторяет.
  it('xargs rm -rf gets the same answer as rm -rf $X', () => {
    expect(bash('xargs rm -rf').allow).toBe(bash('rm -rf $X').allow);
  });
});
