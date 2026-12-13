import { describe, expect, it } from 'vitest';
import { cmdCompoundBodies } from './cmd-compound.ts';

/**
 * Тела составных команд cmd `if` и `for`: каждое — строка, которую обход читает заново как cmd.
 * Границы условия `if` перебираются, поэтому настоящее тело всегда среди результатов.
 */

describe('if', () => {
  it.each([
    ['exist', ['if', 'exist', 'x', 'rd', '/s', '/q', '.']],
    ['defined', ['if', 'defined', 'X', 'rd', '/s', '/q', '.']],
    ['not exist', ['if', 'not', 'exist', 'x', 'rd', '/s', '/q', '.']],
    ['errorlevel', ['if', 'errorlevel', '1', 'rd', '/s', '/q', '.']],
    ['/i with not and ==', ['if', '/i', 'not', 'a==b', 'rd', '/s', '/q', '.']],
    ['a plain ==', ['if', 'a==b', 'rd', '/s', '/q', '.']],
    ['an EQU comparison', ['if', '/i', 'not', 'a', 'EQU', 'b', 'rd', '/s', '/q', '.']],
    ['a capital IF', ['IF', 'EXIST', 'x', 'rd', '/s', '/q', '.']],
  ])('%s → the body is among the results', (_form, words) => {
    expect(cmdCompoundBodies(words)).toContain('rd /s /q .');
  });

  it('parentheses are stripped and else gives a second body', () => {
    const bodies = cmdCompoundBodies([
      'if',
      'exist',
      'x',
      '(rd',
      '/s',
      '.)',
      'else',
      '(echo',
      'no)',
    ]);
    expect(bodies).toContain('rd /s .');
    expect(bodies).toContain('echo no');
  });

  it('a lone if has no body; a short one over-reads its tail, never more', () => {
    expect(cmdCompoundBodies(['if'])).toEqual([]);
    expect(cmdCompoundBodies(['if', 'exist'])).toEqual([]);
    expect(cmdCompoundBodies(['if', 'exist', 'x'])).toEqual(['x']);
  });
});

describe('for', () => {
  it('the words after do are the body', () => {
    expect(cmdCompoundBodies(['for', '%i', 'in', '(a)', 'do', 'rd', '/s', '/q', '.'])).toEqual([
      'rd /s /q .',
    ]);
  });

  it('for /f also yields the command between in and do', () => {
    const bodies = cmdCompoundBodies([
      'for',
      '/f',
      '%i',
      'in',
      "('git",
      "push')",
      'do',
      'echo',
      '%i',
    ]);
    expect(bodies).toContain('git push');
    expect(bodies).toContain('echo %i');
  });

  it('a backquoted usebackq command loses its quotes', () => {
    expect(
      cmdCompoundBodies(['for', '/F', '%i', 'in', '(`git', 'push`)', 'do', 'echo', '%i']),
    ).toContain('git push');
  });

  it('without /f the set is a list of names, not a command', () => {
    expect(cmdCompoundBodies(['for', '%i', 'in', '(git', 'push)', 'do', 'echo', '%i'])).toEqual([
      'echo %i',
    ]);
  });

  it('no do → nothing', () => {
    expect(cmdCompoundBodies(['for', '%i', 'in', '(a)'])).toEqual([]);
  });
});

describe('other heads', () => {
  it.each([[['rd', '/s', '.']], [['echo', 'if']], [[]]])('%j → nothing', (words) => {
    expect(cmdCompoundBodies(words)).toEqual([]);
  });
});
