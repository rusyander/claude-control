import { describe, expect, it } from 'vitest';
import { patternOperands } from './pattern-operands.ts';

/**
 * Какие слова команды — только образцы (`pattern-operands.ts`): значение опции со значением у
 * этой команды, операнд предиката `find` без действия; выборки — пока вывод никто не читает.
 */

const marked = (line: string, consumed = false): string[] => {
  const words = line.split(' ');
  // Имя команды — как его даёт `commandName`: без регистра.
  const head = (words[0] as string).toLowerCase();
  const set = patternOperands(head, words, consumed);
  return words.filter((_w, k) => set.has(k));
};

describe('patternOperands', () => {
  it.each([
    ['grep separate value', 'grep -rn x --exclude-dir .git .', ['.git']],
    ['grep inline value', 'grep -rn x --exclude-dir=.git .', ['--exclude-dir=.git']],
    ['grep --include', 'grep -rn x --include *.ts .', ['*.ts']],
    ['tar --exclude', 'tar czf o.tgz --exclude .git .', ['.git']],
    ['tar -X attached', 'tar czf o.tgz -Xlist .', ['-Xlist']],
    ['rsync --filter', 'rsync -a --filter - .git . ../b', ['-']],
    ['rg -g', 'rg x -g !.git', ['!.git']],
    ['diff -x', 'diff -r -x .git a b', ['.git']],
    ['diff -x attached', 'diff -r -x.git a b', ['-x.git']],
    ['PowerShell -Exclude any case', 'Get-ChildItem -Recurse -EXCLUDE .git', ['.git']],
    ['PowerShell -Exclude:value', 'gci -Exclude:.git', ['-Exclude:.git']],
    ['find predicate', 'find . -not -path ./.git/*', ['./.git/*']],
  ])('%s', (_form, line, expected) => {
    expect(marked(line)).toEqual(expected);
  });

  it.each([
    ['tee boolean --ignore-*', 'tee --ignore-interrupts .claude/x'],
    ['patch boolean --ignore-*', 'patch --ignore-whitespace .claude/x p.diff'],
    ['rsync boolean --ignore-existing', 'rsync a --ignore-existing .git/hooks/x'],
    ['rmdir boolean --ignore-*', 'rmdir --ignore-fail-on-non-empty .qwen'],
    ['tar boolean --exclude-vcs', 'tar -xf a.tar --exclude-vcs .claude/x'],
    ['an unknown head', 'cp --exclude .claude/x y'],
    ['an unknown inline option', 'tee --ignore-this=.claude/x'],
    ['a prefix spelling', 'grep x --exclude-d .claude/x'],
    ['the value of a value option', 'grep x --exclude --exclude'],
    ['grep -i is a flag', 'grep -i .claude/x'],
    ['PowerShell colon form on a GNU command', 'grep -exclude:.git x'],
    ['Copy-Item -Exclude acts on what it selects', 'copy-item -Recurse x -Exclude .qwen'],
  ])('%s → no pattern beyond values of known options', (_form, line) => {
    const words = marked(line);
    expect(words.every((w) => !w.includes('.claude/') && w !== '.qwen')).toBe(true);
  });

  it('the value of a value option is itself the pattern, the next word is not', () => {
    expect(marked('grep x --exclude --exclude .claude/x')).toEqual(['--exclude']);
  });

  it('find with an action keeps its patterns as targets', () => {
    expect(marked('find . -path ./.git/hooks/* -delete')).toEqual([]);
    expect(marked('find . -path ./.git/hooks/* -exec rm {} +')).toEqual([]);
  });

  it('selections whose output another command reads are targets', () => {
    expect(marked('find . -path ./.claude/*', true)).toEqual([]);
    expect(marked('Get-ChildItem -Recurse -Filter .claude', true)).toEqual([]);
    expect(marked('ls -I .git', true)).toEqual([]);
  });

  it('exclusions stay patterns when the output is read: excluded entries never reach it', () => {
    expect(marked('grep -rl x --exclude-dir .git .', true)).toEqual(['.git']);
    expect(marked('rsync -a --exclude .git . ../b', true)).toEqual(['.git']);
  });
});
