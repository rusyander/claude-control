import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { homeDir } from '../../platform/os-kind.ts';
import { mapClaudePermission } from '../../adapters/claude/permission.ts';
import { shellLockCopy } from './__fixtures__/shell-lock-copy.ts';
import { decidePermit } from './permit.ts';
import { parseCmd, parsePowerShell } from './exec-argv/foreign.ts';
import { hole, parameter, shownWord, startsWithValue, variable } from './exec-argv/marks.ts';

/**
 * Разведка 23.11 (ts-l-01): `T=$(mktemp -d); …; rm -rf "$T"` отказывалось как `cli-config` — вывод
 * команды в начале цели удаления считался маской файлов текущего каталога (`rm -rf *`), а отказ
 * печатал байты меток дыр. Вывод команды — значение, как `$OUT` (P04: судья не судит по тексту;
 * что удалено вне копии, ловит шаг как защищённый корень). Маска по-прежнему судится в текущем
 * каталоге, закрытые имена после значения закрыты, а видимые из строки `pwd` и `echo X` — путь.
 */

const copy = shellLockCopy('permit-substitution-');
const { bash, root } = copy;
beforeAll(() => {
  mkdirSync(join(root, 'tools', 'report'), { recursive: true });
  mkdirSync(join(root, 'sub'), { recursive: true });
});
afterAll(copy.remove);

describe('a command output or a parameter expansion at the start of a removal target is a value', () => {
  it.each([
    ['mktemp then rm of the variable', 'T=$(mktemp -d); rm -rf "$T"'],
    ['rm of the output itself', 'rm -rf $(mktemp -d)'],
    ['a path under the variable', 'T=$(mktemp -d); rm -rf "$T/report"'],
    ['backticks', 'T=`mktemp -d`; rm -rf "$T"'],
    ['a parameter with a default', 'rm -rf "${TMPDIR:-tmp}/x"'],
    // `/` в значении по умолчанию: чтение PowerShell не должно резать слово по `/` внутри дыры.
    ['a parameter with a default path', 'rm -rf "${TMPDIR:-/tmp}/x"'],
    ['the repository top level', 'rm -rf "$(git rev-parse --show-toplevel)/build"'],
    ['cd into the repository top level', 'cd "$(git rev-parse --show-toplevel)" && pnpm test'],
    ['echo of an unknown variable', 'rm -rf $(echo "$T")'],
    ['an unknown variable', 'rm -rf "$OUT"'],
    [
      'scout form 1 (subshell, redirect into the copy of the output)',
      `cd "${root}/tools/report" && T=$(mktemp -d); cp -r report tests "$T"/; git show HEAD:tools/report/loader.py > "$T/report/loader.py"; (cd "$T" && python -m unittest tests.test_loader); rm -rf "$T"`,
    ],
    [
      'scout form 2 (&& chain)',
      `cd "${root}/tools/report" && T=$(mktemp -d) && cp -r report tests "$T"/ && cd "$T" && python -m unittest discover -s tests; rm -rf "$T"`,
    ],
  ])('%s → allowed', (_form, command) => {
    expect(bash(command)).toMatchObject({ allow: true });
  });
});

describe('a glob or a name after the value stays refused', () => {
  it.each([
    ['a bare star', 'rm -rf *'],
    ['a star under the dot', 'rm -rf ./*'],
    ['pwd then a star', 'rm -rf "$(pwd)"/*'],
    ['pwd itself', 'rm -rf $(pwd)'],
    ['pwd in backticks then a star', 'rm -rf `pwd`/*'],
    ['pwd, a cd, then the closed name', 'T=$(pwd); cd sub && rm -rf "$T/.claude"'],
    // `.` после `cd` перечитался бы в новом каталоге, а `$T` — каталог на миг вызова `pwd`: значение
    // не выводится, слово судится как маска (иначе `$T/build` прошло бы как `./build`).
    ['pwd with a cd in the line is not read as the dot', 'T=$(pwd); cd sub && rm -rf "$T/build"'],
    ['the closed name after an output', 'rm -rf "$(mktemp -d)/.claude"'],
    ['the closed name after a variable holding an output', 'T=$(mktemp -d); rm -rf "$T/.claude"'],
    ['echo of the closed name', 'rm -rf $(echo .claude)'],
    ['echo of a star', 'rm -rf $(echo *)'],
    ['the top level, then the closed name', 'rm -rf "$(git rev-parse --show-toplevel)/.claude"'],
    ['a redirect into settings after an output', 'echo x > "$(mktemp -d)/settings.local.json"'],
    ['the parent of a known value', 'T=$(mktemp -d); rm -rf "${T%%x}"'],
    ['a home variable with a default', 'rm -rf "${HOME:-x}"'],
    ['the parent of a known value with a slash', 'T=$(mktemp -d); rm -rf "${T%/*}"'],
    ['a home variable with a default path', 'rm -rf "${HOME:-/x}"'],
  ])('%s → refused cli-config', (_form, command) => {
    expect(bash(command)).toMatchObject({ allow: false, code: 'cli-config' });
  });

  it.each([
    ['pwd after a cd to the parent', 'cd .. && rm -rf "$(pwd)"/*'],
    ['a publishing word hidden in echo', 'git $(echo push)'],
  ])('%s → refused', (_form, command) => {
    expect(bash(command)).toMatchObject({ allow: false });
  });
});

describe('the home of the core named through an output is refused', () => {
  const ctx = {
    ...copy.ctx,
    platformPaths: [join(homeDir(), '.agentdeck-core-substitution-test')],
  };
  it.each([
    ['echo of the home', 'rm -rf $(echo ~)'],
    ['a variable holding the echo of the home', 'H=$(echo ~); rm -rf "$H"'],
  ])('%s → refused platform-path', (_form, command) => {
    expect(bash(command, ctx)).toMatchObject({ allow: false, code: 'platform-path' });
  });
});

describe('a refusal names the word readably', () => {
  const reasonOf = (command: string): string => {
    const verdict = bash(command);
    if (verdict.allow) throw new Error(`allowed: ${command}`);
    return verdict.reason;
  };

  it.each([
    ['a star under the dot', 'rm -rf ./*', './*'],
    ['an output before the closed name', 'rm -rf "$(mktemp -d)/.claude"', '$(…)/.claude'],
    ['a variable before the closed name', 'rm -rf "$X/.claude"', '$X/.claude'],
    ['a parameter before the closed name', 'rm -rf "${X:-a}/.claude"', '${X…}/.claude'],
  ])('%s: the reason shows the word', (_form, command, shown) => {
    expect(reasonOf(command)).toContain(shown);
  });

  it.each([
    'rm -rf *',
    'rm -rf "$(mktemp -d)/.claude"',
    'rm -rf "${X:-a}/.claude"',
    'cat <(echo)/x > .claude/a',
  ])('no mark bytes in the reason of %s', (command) => {
    const reason = reasonOf(command);
    expect(reason).not.toContain('\u0000');
    expect(reason).not.toContain('\u0001');
  });

  it('the reason of cli-config says what to do', () => {
    expect(reasonOf('rm -rf *')).toContain('write the path literally');
  });
});

describe('shownWord / startsWithValue', () => {
  it.each([
    ['a variable', hole('$NAME'), '$NAME'],
    ['an output', hole('()'), '$(…)'],
    ['a parameter with a name', hole('{TMPDIR'), '${TMPDIR…}'],
    ['a parameter without a name', hole('{'), '${…}'],
    ['a process substitution', hole('<'), '<(…)'],
    ['a glob', hole(), '*'],
  ])('%s is shown as %s', (_what, word, shown) => {
    expect(shownWord(`${word}/x`)).toBe(`${shown}/x`);
  });

  it('a literal word is shown as is', () => {
    expect(shownWord('/a/b')).toBe('/a/b');
  });

  it.each([
    ['a variable', hole('$T'), true],
    ['an output', hole('()'), true],
    ['a parameter', hole('{T'), true],
    ['a glob', hole(), false],
    ['a process substitution', hole('<'), false],
    ['a literal', 'abc', false],
    ['a value that is not first', `a${hole('()')}`, false],
  ])('%s → %s', (_what, word, expected) => {
    expect(startsWithValue(word)).toBe(expected);
  });
});

describe('a braced or percent name with a path separator is a value in the PowerShell and cmd readings', () => {
  const lastWord = (script: { commands: { words: string[] }[] }): string | undefined =>
    script.commands[0]?.words.at(-1);

  it.each([
    ['a default path', 'Remove-Item -Recurse "${TMPDIR:-/tmp}/x"', `${parameter('')}/x`],
    ['a backslash', 'Remove-Item -Recurse "${env:T\\x}\\y"', `${parameter('')}\\y`],
    ['a plain braced name', 'Remove-Item -Recurse "${HOME}/x"', `${variable('home')}/x`],
  ])('PowerShell: %s', (_what, command, word) => {
    expect(lastWord(parsePowerShell(command))).toBe(word);
  });

  it.each([
    ['a separator in the name', 'del /s %A/B%\\x', `${parameter('')}\\x`],
    ['a plain name', 'del /s %TMP%\\x', `${variable('TMP')}\\x`],
  ])('cmd: %s', (_what, command, word) => {
    expect(lastWord(parseCmd(command))).toBe(word);
  });

  it.each([
    ['a backslash path', 'Get-Content "${C:\\x\\Y}"', 'C:\\x\\Y'],
    ['a slash path, lower case drive', 'Get-Content "${c:/x/Y}"', 'c:/x/Y'],
  ])('PowerShell: a drive path in braces stays the literal path (%s)', (_what, command, word) => {
    expect(lastWord(parsePowerShell(command))).toBe(word);
  });
});

// `${C:\путь}` в PowerShell читает файл: слово называет путь и судится как путь платформы или учётных
// данных, а не как неизвестное значение. Буква диска — только у Windows, на других системах строки нет.
describe.skipIf(process.platform !== 'win32')('a drive path in ${…} is judged as that path', () => {
  const core = join(homeDir(), '.agentdeck-core-shell-lock-test', 'token');
  const credentialFile = join(homeDir(), '.agentdeck-cred-lock-test', 'creds.json');
  const withCredentials = {
    ...copy.ctx,
    readScope: { roots: [], human: [], credentials: [credentialFile] },
  };
  const askPs = (command: string, ctx = copy.ctx) =>
    decidePermit(mapClaudePermission({ tool: 'PowerShell', input: { command } }), ctx, 'work');

  it.each([
    ['backslashes', `Get-Content \${${core}}`],
    ['slashes', `Get-Content \${${core.replace(/\\/g, '/')}}`],
    ['a lower case drive', `Get-Content \${${core.replace(/^./, (d) => d.toLowerCase())}}`],
  ])('the core home through braces, %s → refused platform-path', (_form, command) => {
    expect(askPs(command)).toMatchObject({ allow: false, code: 'platform-path' });
  });

  it('a CLI credential file through braces → refused credential-path', () => {
    expect(askPs(`Get-Content \${${credentialFile}}`, withCredentials)).toMatchObject({
      allow: false,
      code: 'credential-path',
    });
  });

  it('a braced name that is not a drive path is still a value: TMPDIR with a default path passes', () => {
    expect(askPs('Remove-Item -Recurse "${TMPDIR:-/tmp}/x"')).toMatchObject({ allow: true });
  });
});
