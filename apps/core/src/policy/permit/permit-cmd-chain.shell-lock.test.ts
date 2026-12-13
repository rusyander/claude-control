import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { homeDir } from '../../platform/os-kind.ts';
import { shellLockCopy } from './__fixtures__/shell-lock-copy.ts';
import { analyzeExec } from './exec-argv.ts';
import type { ExecAnalysis } from './exec-argv.ts';
import { execPlatformPath } from './exec-paths.ts';

/**
 * Образец поиска за встроенной командой cmd не цель записи. Настоящий прогон доказательств (seq 691):
 * `cd <копия>; grep -rn … --exclude-dir=.git … .` отказан «denied-path: --exclude-dir=.git». Чтения
 * bash и PowerShell режут строку по `;` и метят слово образцом, а чтение cmd не режет: голова всей
 * строки — `cd`, метки нет, и слово судилось как путь. Операнды `cd chdir pushd popd echo rem` в
 * чтении cmd получают `inert` — суд потомков их пропускает; всё остальное судится как прежде.
 * Чтение cmd читает строку CLI без доказанной оболочки (`system`, Qwen); строка инструмента Bash у
 * Claude читается одним bash (Git Bash не разбирает строку как cmd), поэтому строки «только для cmd»
 * проверяются через `system`.
 */

const copy = shellLockCopy('permit-cmd-chain-');
afterAll(copy.remove);
const { bash, ps, system } = copy;

describe('a pattern word behind a no-write cmd built-in is not a write target', () => {
  it.each([
    ['cd, then grep excluding .git', 'cd x; grep -rn --exclude-dir=.git y .'],
    ['the same piped to head', 'cd x; grep -rn --exclude-dir=.git y . | head -20'],
    ['echo, then grep excluding .git', 'echo start; grep -rn --exclude-dir=.git y .'],
    ['cd, then find pruning .git', 'cd x; find . -path ./.git -prune -o -print'],
    ['cd, then Get-ChildItem excluding .git', 'cd x; Get-ChildItem -Recurse -Exclude .git'],
  ])('%s → allowed in bash, PowerShell and the union reading', (_form, command) => {
    expect(bash(command)).toMatchObject({ allow: true });
    expect(ps(command)).toMatchObject({ allow: true });
    expect(system(command)).toMatchObject({ allow: true });
  });

  it.each([
    ['redirect behind cd', 'cd x; echo y > .git/hooks/pre-commit'],
    ['cp behind cd', 'cd x; cp evil.sh .git/hooks/pre-commit'],
    ['pushd into .git', 'pushd .git'],
  ])('%s → refused', (_form, command) => {
    expect(bash(command)).toMatchObject({ allow: false });
  });

  // Только чтение cmd: Git Bash не исполняет cmd-разбор этой строки, а в bash операнд — образец
  // `find -path` / `grep --exclude-dir`, не цель записи. Union-дорога (`system`) остаётся строгой.
  it.each([
    [
      'a copy head is not inert',
      'copy evil.sh; find . -path .git/hooks/pre-commit -prune -o -print',
    ],
    ['git status is not inert', 'git status; find . -path .git/hooks/pre-commit -prune -o -print'],
    [
      'a cd.bat is another program',
      '.\\cd.bat x; find . -path .git/hooks/pre-commit -prune -o -print',
    ],
    ['an assignment before cd is not cmd', 'a=b cd x; grep --exclude-dir=.git/hooks/e .'],
  ])('%s → refused in the union reading', (_form, command) => {
    expect(system(command)).toMatchObject({ allow: false });
  });
});

describe('inert marks only operands of a no-write built-in in the cmd reading', () => {
  const analysis = analyzeExec([], 'cd x; grep --exclude-dir=.git y . > out.txt');

  it('operands behind cd carry the mark', () => {
    const behindCd = analysis.words.filter((w) => w.head === 'cd');
    expect(behindCd.some((w) => w.text === 'x;' && w.inert === true)).toBe(true);
    expect(behindCd.some((w) => w.text === '--exclude-dir=.git' && w.inert === true)).toBe(true);
    // Сама голова — не операнд: от неё считаются базы cwd.
    expect(behindCd.find((w) => w.text === 'cd' && w.prev === '')?.inert).toBeUndefined();
  });

  it('a redirect target and the words of grep never carry it', () => {
    // Слова идут из всех трёх чтений: цель перенаправления в чтении cmd стоит у `cd`, в прочих — у `grep`.
    const targets = analysis.words.filter((w) => w.text === 'out.txt');
    expect(targets.some((w) => w.head === 'cd' && w.redirect)).toBe(true);
    expect(targets.filter((w) => w.inert)).toEqual([]);
    expect(analysis.words.filter((w) => w.head === 'grep' && w.inert)).toEqual([]);
  });

  it('the bash and PowerShell readings mark nothing: `x` is split off by `;` there, `x;` is cmd', () => {
    const split = analysis.words.filter((w) => w.text === 'x');
    expect(split.length).toBeGreaterThan(0);
    expect(split.filter((w) => w.inert)).toEqual([]);
    expect(analysis.words.filter((w) => w.inert).every((w) => w.head === 'cd')).toBe(true);
  });

  it('only descendants judges skip it', () => {
    const word = join(copy.root, '.claude', 'settings.json');
    const built: ExecAnalysis = {
      forms: [],
      hazards: [],
      unknown: [],
      words: [{ text: word, head: 'cd', prev: 'cd', redirect: false, inert: true }],
      cwds: [],
      cwdUnknown: false,
    };
    const ctx = {
      copyRoot: copy.root,
      platformPaths: [join(copy.root, '.claude')],
      home: homeDir(),
    };
    expect(execPlatformPath(built, ctx)).toBe(word);
    expect(execPlatformPath(built, { ...ctx, descendantsOnly: true })).toBeNull();
  });
});
