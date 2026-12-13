import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { escapesCopy, pieceMatcher, writeBackFromBase, type HandOffBase } from './hand-off-base.ts';

/**
 * Основа шага передачи: пути куска — имена файлов, пока такой файл есть (F-15), и путь, чей каталог
 * делегат подменил ссылкой наружу, копией не считается (F-01). Настоящие файлы и точка соединения
 * во временном каталоге.
 */

const dirs: string[] = [];
const tmp = (): string => {
  const d = mkdtempSync(join(tmpdir(), 'hand-off-escape-'));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('pieceMatcher: a piece path is a file name while such a file exists (F-15)', () => {
  it('a file named src/[id].tsx matches only itself, not the glob class neighbours', () => {
    const dir = tmp();
    mkdirSync(join(dir, 'src'));
    writeFileSync(join(dir, 'src/[id].tsx'), 'x');
    const inside = pieceMatcher(dir, ['src/[id].tsx'], ['src/[id].tsx', 'src/i.tsx', 'src/d.tsx']);
    expect(inside('src/[id].tsx')).toBe(true);
    expect(inside('src/i.tsx')).toBe(false);
    expect(inside('src/d.tsx')).toBe(false);
  });

  it('with no such file anywhere the path stays a pattern', () => {
    const dir = tmp();
    const inside = pieceMatcher(dir, ['src/[id].tsx'], ['src/i.tsx']);
    expect(inside('src/i.tsx')).toBe(true);
    expect(inside('src/other.tsx')).toBe(false);
  });

  it('a name known from the base or the changed list counts as a file even when absent from the copy', () => {
    const dir = tmp();
    const inside = pieceMatcher(dir, ['src/[id].tsx'], ['src/[id].tsx']);
    expect(inside('src/[id].tsx')).toBe(true);
    expect(inside('src/i.tsx')).toBe(false);
  });
});

describe('escapesCopy and the write-back through a link (F-01)', () => {
  function copyWithLink(): { dir: string; outside: string } {
    const dir = tmp();
    const outside = tmp();
    writeFileSync(join(outside, 'x.ts'), 'parent');
    symlinkSync(outside, join(dir, 'sub'), 'junction');
    mkdirSync(join(dir, 'plain'));
    return { dir, outside };
  }

  it('a plain path stays inside, a path under a link to another directory escapes', () => {
    const { dir } = copyWithLink();
    expect(escapesCopy(dir, 'plain/a.ts')).toBe(false);
    expect(escapesCopy(dir, 'sub/x.ts')).toBe(true);
  });

  it('write-back never writes through the link: the file outside the copy keeps the delegate content', () => {
    const { dir, outside } = copyWithLink();
    // Основа снята до того, как делегат подменил каталог ссылкой: в ней путь с содержимым родителя.
    const base: HandOffBase = new Map([['sub/x.ts', Buffer.from('parent')]]);
    writeFileSync(join(outside, 'x.ts'), 'delegate');
    writeBackFromBase(base, dir, 'sub/x.ts');
    expect(readFileSync(join(outside, 'x.ts'), 'utf8')).toBe('delegate');
    // Без ссылки тот же вызов возвращает файл к основе — проверка не пуста.
    writeFileSync(join(dir, 'plain/y.ts'), 'delegate');
    writeBackFromBase(new Map([['plain/y.ts', Buffer.from('parent')]]), dir, 'plain/y.ts');
    expect(readFileSync(join(dir, 'plain/y.ts'), 'utf8')).toBe('parent');
  });
});

describe('escapesCopy: the path itself and an unresolvable copy (F-06, F-208, F-220)', () => {
  it('a piece path that is itself a junction to a folder outside escapes', () => {
    const dir = tmp();
    const outside = tmp();
    mkdirSync(join(dir, 'src'));
    symlinkSync(outside, join(dir, 'src/s.ts'), 'junction');
    writeFileSync(join(dir, 'src/t.ts'), 'x');
    expect(escapesCopy(dir, 'src/s.ts')).toBe(true);
    expect(escapesCopy(dir, 'src/t.ts')).toBe(false);
    expect(escapesCopy(dir, 'src/new.ts')).toBe(false);
  });

  it('write-back never replaces a leaf link: the folder behind it keeps its file', () => {
    const dir = tmp();
    const outside = tmp();
    mkdirSync(join(dir, 'src'));
    writeFileSync(join(outside, 'keep.txt'), 'keep');
    symlinkSync(outside, join(dir, 'src/s.ts'), 'junction');
    writeBackFromBase(new Map([['src/s.ts', Buffer.from('parent')]]), dir, 'src/s.ts');
    writeBackFromBase(new Map([['src/s.ts', null]]), dir, 'src/s.ts');
    expect(readFileSync(join(outside, 'keep.txt'), 'utf8')).toBe('keep');
  });

  it('a dangling link as the copy root or as a directory of the path is unresolvable, so it escapes', () => {
    const gone = tmp();
    const holder = tmp();
    symlinkSync(gone, join(holder, 'root'), 'junction');
    symlinkSync(gone, join(holder, 'sub'), 'junction');
    rmSync(gone, { recursive: true, force: true });
    expect(escapesCopy(join(holder, 'root'), 'a.ts')).toBe(true);
    expect(escapesCopy(holder, 'sub/a.ts')).toBe(true);
  });
});
