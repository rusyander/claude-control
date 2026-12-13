import { describe, expect, it } from 'vitest';
import { quoteGitPath, unquoteGitPath } from './git-path.ts';

describe('lib/git-path: git C-quoting of a path', () => {
  it('a plain or non-ASCII path stays as is (core.quotepath=false)', () => {
    expect(quoteGitPath('src/a b.ts')).toBe('src/a b.ts');
    expect(quoteGitPath('src/привет.ts')).toBe('src/привет.ts');
    expect(unquoteGitPath('src/a b.ts')).toBe('src/a b.ts');
  });

  it('TAB, LF, quote, backslash and control characters are quoted as git does', () => {
    expect(quoteGitPath('src/conf\tig.ts')).toBe('"src/conf\\tig.ts"');
    expect(quoteGitPath('a\nb')).toBe('"a\\nb"');
    expect(quoteGitPath('say "hi"')).toBe('"say \\"hi\\""');
    expect(quoteGitPath('a\\b')).toBe('"a\\\\b"');
    expect(quoteGitPath('x\u0001y')).toBe('"x\\001y"');
  });

  it('unquote decodes escapes and octal UTF-8 bytes exactly', () => {
    expect(unquoteGitPath('"src/conf\\tig.ts"')).toBe('src/conf\tig.ts');
    expect(unquoteGitPath('"\\320\\277\\321\\200.ts"')).toBe('пр.ts');
    expect(unquoteGitPath('"say \\"hi\\""')).toBe('say "hi"');
  });

  it('quote then unquote returns the original for every awkward name', () => {
    for (const name of [
      'a\tb',
      'a\nb',
      '"',
      '\\',
      'q"\\\t\r\n\u007f',
      'пр\tив',
      'x\u001by',
      // Знак вне BMP (суррогатная пара): имя читается обратно по кодовым точкам, не по единицам UTF-16 (F-02).
      'src/a\t😀.ts',
      'a😀\\b𠀀"c',
    ])
      expect(unquoteGitPath(quoteGitPath(name))).toBe(name);
  });

  it('F-02 a name with an astral character next to an escape is decoded whole', () => {
    expect(unquoteGitPath('"a😀\\tb"')).toBe('a😀\tb');
    expect(unquoteGitPath('"\\360\\237\\230\\200.ts"')).toBe('😀.ts');
  });

  it('F-324/F-325 a malformed quoted name is read in a fixed, lossless way', () => {
    // Одна кавычка и пустое имя — не имя в кавычках: как есть.
    expect(unquoteGitPath('"')).toBe('"');
    expect(unquoteGitPath('""')).toBe('');
    // Обрыв экранирования в конце тела: обратная черта остаётся, байт 0 не рождается.
    expect(unquoteGitPath('"abc\\"')).toBe('abc\\');
    // Неполная восьмеричная запись и неизвестное экранирование — сам знак.
    expect(unquoteGitPath('"\\3"')).toBe('3');
    expect(unquoteGitPath('"\\34"')).toBe('34');
    expect(unquoteGitPath('"a\\qb"')).toBe('aqb');
    // Экранированный знак вне BMP — знак целиком.
    expect(unquoteGitPath('"\\😀"')).toBe('😀');
  });
});
