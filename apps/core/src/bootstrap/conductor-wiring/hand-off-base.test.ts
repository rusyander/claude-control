import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { LiveTask } from '../../journal/resume.ts';
import { handOffBaseOf, noteHandOffBase, writeBackFromBase } from './hand-off-base.ts';

/**
 * Основа шага передачи (этап 18, P228; F-138): потолок 8 МБ, нечитаемый файл, удалённый родителем
 * файл и переснятие после неудачи. Настоящие файлы во временном каталоге, задача — только ключ.
 */

const dirs: string[] = [];
const dirOf = (): string => {
  const d = mkdtempSync(join(tmpdir(), 'hand-off-base-'));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const taskOf = (): LiveTask => ({}) as LiveTask;
const MB = 1024 * 1024;

describe('stage 18 hand-off base (F-138)', () => {
  it('exactly the ceiling is taken; one byte over is not, and nothing is kept for the hand-off', () => {
    const dir = dirOf();
    writeFileSync(join(dir, 'a.bin'), Buffer.alloc(4 * MB));
    writeFileSync(join(dir, 'b.bin'), Buffer.alloc(4 * MB));
    const ok = taskOf();
    expect(noteHandOffBase(ok, 'h1', dir, ['a.bin', 'b.bin'])).toBe(true);
    expect(handOffBaseOf(ok, 'h1')?.size).toBe(2);
    writeFileSync(join(dir, 'c.bin'), Buffer.alloc(1));
    const over = taskOf();
    expect(noteHandOffBase(over, 'h1', dir, ['a.bin', 'b.bin', 'c.bin'])).toBe(false);
    expect(handOffBaseOf(over, 'h1')).toBeUndefined();
  });

  it('a failed take is retaken later on a smaller set; a taken base is never replaced', () => {
    const dir = dirOf();
    writeFileSync(join(dir, 'big.bin'), Buffer.alloc(9 * MB));
    writeFileSync(join(dir, 'small.ts'), 'x');
    const task = taskOf();
    expect(noteHandOffBase(task, 'h1', dir, ['big.bin'])).toBe(false);
    expect(noteHandOffBase(task, 'h1', dir, ['small.ts'])).toBe(true);
    expect(handOffBaseOf(task, 'h1')?.size).toBe(1);
    writeFileSync(join(dir, 'later.ts'), 'y');
    expect(noteHandOffBase(task, 'h1', dir, ['later.ts'])).toBe(true);
    expect([...(handOffBaseOf(task, 'h1')?.keys() ?? [])]).toEqual(['small.ts']);
  });

  it('a file that cannot be read (a directory in its place) fails the take; a file the parent removed is a null entry', () => {
    const dir = dirOf();
    mkdirSync(join(dir, 'dir.ts'));
    const unreadable = taskOf();
    expect(noteHandOffBase(unreadable, 'h1', dir, ['dir.ts'])).toBe(false);
    expect(handOffBaseOf(unreadable, 'h1')).toBeUndefined();
    const gone = taskOf();
    expect(noteHandOffBase(gone, 'h1', dir, ['gone.ts'])).toBe(true);
    expect([...(handOffBaseOf(gone, 'h1') ?? [])]).toEqual([['gone.ts', null]]);
  });

  it('write-back returns a file to the base content, not to the unit base', () => {
    const dir = dirOf();
    writeFileSync(join(dir, 'p.ts'), 'parent');
    const task = taskOf();
    noteHandOffBase(task, 'h1', dir, ['p.ts']);
    writeFileSync(join(dir, 'p.ts'), 'delegate');
    writeBackFromBase(handOffBaseOf(task, 'h1')!, dir, 'p.ts');
    expect(readFileSync(join(dir, 'p.ts'), 'utf8')).toBe('parent');
  });
});
