import { afterAll, describe, expect, it } from 'vitest';
import { shellLockCopy } from './__fixtures__/shell-lock-copy.ts';
import { landingWords } from './exec-argv/copy-landing.ts';
import { hole } from './exec-argv/marks.ts';

/**
 * Копия в каталог-предок судится по месту, куда ляжет источник (F-04): `cp -r x/.claude .` пишет
 * в `./.claude`, хотя словами называет только `x/.claude` и `.`.
 */

const copy = shellLockCopy('permit-copy-landing-');
afterAll(copy.remove);
const { bash, ps, system } = copy;

describe('a copy into an ancestor is judged where the source lands', () => {
  it.each([
    ['cp -r x/.claude .', 'cp -r x/.claude .'],
    ['cp -r x/.claude ./', 'cp -r x/.claude ./'],
    [
      'the reviewer sequence',
      'mkdir -p x/.claude && echo "{}" > x/.claude/settings.local.json && cp -r x/.claude .',
    ],
    ['cp -t . x/.claude', 'cp -r -t . x/.claude'],
    ['cp --target-directory=.', 'cp -r --target-directory=. x/.claude'],
    ['ln -s into the copy root', 'ln -s ../x/.claude .'],
    ['mv into the copy root', 'mv x/.claude .'],
    ['install into the copy root', 'install -d x/.claude .'],
    ['Copy-Item -Destination .', 'Copy-Item -Recurse x/.claude -Destination .'],
  ])('%s → refused cli-config', (_form, command) => {
    expect(bash(command)).toMatchObject({ allow: false, code: 'cli-config' });
  });

  it('PowerShell Copy-Item through the PowerShell tool → refused cli-config', () => {
    expect(ps('Copy-Item -Recurse x/.claude -Destination .')).toMatchObject({
      allow: false,
      code: 'cli-config',
    });
  });

  it.each([
    ['cp -r x/. . (contents)', 'cp -r x/. .'],
    ['rsync -a x/ . (contents)', 'rsync -a x/ .'],
    ['cp -r x/* .', 'cp -r x/* .'],
    ['a source the judge cannot see into', 'cp -r "$SRC" .'],
    ['robocopy copies contents', 'robocopy x . /E'],
    ['mv x/.git .', 'mv x/.git .'],
    ['rsync into the copy root', 'rsync -a x/.qwen .'],
    ['cp into .git through its parent', 'cp -r x/hooks .git'],
  ])('%s → refused', (_form, command) => {
    expect(bash(command)).toMatchObject({ allow: false });
  });

  it.each([
    ['a plain copy', 'cp a.txt b.txt'],
    ['a directory copy elsewhere', 'cp -r src/ dist/'],
    ['.claude copied into a backup folder', 'cp -r x/.claude backup/'],
    ['rsync contents out of the copy', 'rsync -a src/ ../backup'],
    ['rsync of the copy excluding .qwen', 'rsync -a --exclude .qwen . ../backup'],
    ['a file into the copy root', 'cp README.md .'],
    ['files into the copy root', 'cp a.txt b.txt .'],
    ['mv into a folder', 'mv a.txt b/'],
    ['contents into an ordinary folder', 'cp -r x/. build/'],
  ])('%s → allowed', (_form, command) => {
    expect(bash(command)).toMatchObject({ allow: true });
  });
});

/**
 * cmd не знает кавычек и `;`: в `cp a b; sed 's/x, //' c` слово `//'` — обрывок текста sed, а не путь.
 * Склейка «цель + имя источника» дала `//'/a` — форму доли Windows — и отказ (ts-l-03, 23.11).
 */
describe('a text fragment that looks like a bare UNC host is no copy destination', () => {
  it.each([
    ['cp then sed with `//` in the text', "cp a b; sed 's/x, //' c"],
    ['cp then grep with `//` in the text', "cp src/index.ts B/index.orig.ts; grep -c 'a //' f"],
    [
      'the ts-l-03 line',
      "cp src/index.ts $B/index.orig.ts; sed 's/archiveAccount, //' $B/index.orig.ts > src/index.ts; cp $B/index.orig.ts src/index.ts",
    ],
    ['a bare host as the destination', 'cp a //host'],
  ])('%s → allowed in bash and in the union reading', (_form, command) => {
    expect(bash(command)).toMatchObject({ allow: true });
    expect(system(command)).toMatchObject({ allow: true });
  });

  it.runIf(process.platform === 'win32').each([
    ['a share destination', 'cp a //host/share'],
    ['a share destination with a trailing slash', 'cp a //host/share/'],
    ['an administrative share destination', 'cp -r a //localhost/C$/Users'],
    ['a share as a read operand', 'cat //host/share/f'],
  ])('%s → refused', (_form, command) => {
    expect(bash(command)).toMatchObject({ allow: false, code: 'platform-path' });
  });

  it.runIf(process.platform === 'win32')(
    'the refusal names the share and condition, with no hole bytes',
    () => {
      const share = bash('cat //host/share/f');
      expect(share).toMatchObject({ allow: false });
      const reason = share.allow ? '' : share.reason;
      expect(reason).toContain('network share path that cannot be resolved: //host/share/f');
      expect(reason).toContain('name paths inside the copy');
      expect(reason).not.toContain('core home');

      const hole = bash('cp a //host/$SHARE');
      expect(hole).toMatchObject({ allow: false, code: 'platform-path' });
      const holeReason = hole.allow ? '' : hole.reason;
      expect(holeReason).toContain('network share path that cannot be resolved: //host/$SHARE');
      // eslint-disable-next-line no-control-regex -- проверка и есть поиск меток \0 и \1
      expect(holeReason).not.toMatch(/[\u0000\u0001]/);
    },
  );

  it('landingWords skips a bare host destination and keeps a real one', () => {
    expect(landingWords('cp', ['cp', 'a', "//'"], 0, new Set())).toEqual(["a/'"]);
    expect(landingWords('cp', ['cp', 'a', '//host/share'], 0, new Set())).toContain(
      '//host/share/a',
    );
  });
});

describe('landingWords', () => {
  it('pairs every operand as a destination with every other as a source', () => {
    expect(landingWords('cp', ['cp', '-r', 'x/.claude', '.'], 0, new Set())).toEqual([
      `x/.claude/${hole()}`,
      './.claude',
    ]);
  });

  it('a source that gives its contents lands as a hole', () => {
    expect(landingWords('rsync', ['rsync', '-a', 'x/', '.'], 0, new Set())).toContain(
      `./${hole()}`,
    );
    expect(landingWords('cp', ['cp', '-r', 'x/.', '.'], 0, new Set())).toContain(`./${hole()}`);
  });

  it('a pattern operand is no source', () => {
    const words = ['rsync', '-a', '--exclude', '.qwen', '.', '../backup'];
    expect(landingWords('rsync', words, 0, new Set([3]))).not.toContain('./.qwen');
  });

  it('a head that does not copy gives nothing', () => {
    expect(landingWords('cat', ['cat', 'a', 'b'], 0, new Set())).toEqual([]);
  });
});
