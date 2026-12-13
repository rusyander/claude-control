import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  linkEntryOf,
  readDraftFile,
  removeDraftFile,
  removeLinkEntries,
  writeDraftFile,
} from './draft-files.ts';

/** Удаление файла копии (F-328): нет файла — не ошибка, каталог по пути — ошибка с именем пути. */
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const draft = (): string => {
  const d = mkdtempSync(join(tmpdir(), 'draft-files-'));
  dirs.push(d);
  return d;
};

describe('removeDraftFile', () => {
  it('removes a file; a missing one is not an error', () => {
    const d = draft();
    writeFileSync(join(d, 'a.txt'), 'x');
    removeDraftFile(d, 'a.txt');
    expect(existsSync(join(d, 'a.txt'))).toBe(false);
    expect(() => removeDraftFile(d, 'a.txt')).not.toThrow();
  });

  it('a directory at the path is refused with the path named, and left in place', () => {
    const d = draft();
    mkdirSync(join(d, 'sub'));
    expect(() => removeDraftFile(d, 'sub')).toThrow(/draft file sub not removed/);
    expect(existsSync(join(d, 'sub'))).toBe(true);
  });
});

/**
 * F-01: делегат заменяет каталог копии соединением (junction на Windows, ссылка на каталог в
 * остальных системах) на каталог вне копии; запись, чтение и удаление по пути под ним обязаны
 * отказать и не тронуть чужие файлы.
 */
describe('a path that leaves the copy through a link', () => {
  function setup() {
    const d = draft();
    const outside = draft();
    writeFileSync(join(outside, 'a.md'), 'OUTSIDE ORIGINAL');
    // Соединение каталогов не требует прав администратора на Windows; на других системах это ссылка.
    symlinkSync(outside, join(d, 'docs'), 'junction');
    return { d, outside };
  }

  it('write is refused and the outside file stays as it was', () => {
    const { d, outside } = setup();
    expect(() => writeDraftFile(d, 'docs/a.md', Buffer.from('PARENT CONTENT'))).toThrow(
      /outside the copy/,
    );
    expect(readFileSync(join(outside, 'a.md'), 'utf8')).toBe('OUTSIDE ORIGINAL');
  });

  it('remove is refused and the outside file survives', () => {
    const { d, outside } = setup();
    expect(() => removeDraftFile(d, 'docs/a.md')).toThrow(/outside the copy/);
    expect(existsSync(join(outside, 'a.md'))).toBe(true);
  });

  it('read answers unknown, never the outside content, never absent', () => {
    const { d } = setup();
    const got = readDraftFile(d, 'docs/a.md');
    expect(got).toEqual({ unknown: expect.stringMatching(/outside the copy/) });
  });

  it('a lexical escape is refused too, and an ordinary nested write still works', () => {
    const d = draft();
    expect(() => writeDraftFile(d, '../x.md', Buffer.from('x'))).toThrow(/outside the copy/);
    writeDraftFile(d, 'deep/er/b.md', Buffer.from('ok'));
    expect(readFileSync(join(d, 'deep/er/b.md'), 'utf8')).toBe('ok');
    expect(readDraftFile(d, 'deep/er/b.md')).toEqual({ value: Buffer.from('ok') });
    removeDraftFile(d, 'deep/er/b.md');
    expect(existsSync(join(d, 'deep/er/b.md'))).toBe(false);
  });
});

/**
 * Ссылка на самом конце пути (F-154, F-326): снимается как ссылка, цель не трогается; висячая ссылка
 * читается как «файла нет», а не как отказ чтения; `linkEntryOf` и `removeLinkEntries` находят и
 * снимают первую ссылку на пути.
 */
describe('a link at the end of the path', () => {
  function junctionTo(d: string, rel: string, outside: string): void {
    symlinkSync(outside, join(d, rel), 'junction');
  }

  it('removeDraftFile removes the link itself: the folder behind it and its file survive (F-154)', () => {
    const d = draft();
    const outside = draft();
    writeFileSync(join(outside, 'a.md'), 'OUTSIDE');
    junctionTo(d, 'docs', outside);
    removeDraftFile(d, 'docs');
    expect(existsSync(join(d, 'docs'))).toBe(false);
    expect(readFileSync(join(outside, 'a.md'), 'utf8')).toBe('OUTSIDE');
  });

  it('a dangling link reads as absent, a link to an existing outside folder stays unknown (F-326)', () => {
    const d = draft();
    const gone = draft();
    junctionTo(d, 'dead', gone);
    rmSync(gone, { recursive: true, force: true });
    expect(readDraftFile(d, 'dead')).toEqual({ absent: true });
    const alive = draft();
    writeFileSync(join(alive, 'f.txt'), 'x');
    junctionTo(d, 'live', alive);
    expect(readDraftFile(d, 'live')).toEqual({
      unknown: expect.stringMatching(/outside the copy/),
    });
    expect(readDraftFile(d, '../x')).toEqual({
      unknown: expect.stringMatching(/outside the copy/),
    });
  });

  it('linkEntryOf names the first link on the path: ancestor, the end itself, or none', () => {
    const d = draft();
    const outside = draft();
    mkdirSync(join(d, 'src'));
    writeFileSync(join(d, 'src/plain.ts'), 'p');
    junctionTo(d, 'docs', outside);
    junctionTo(d, 'src/lnk', outside);
    expect(linkEntryOf(d, 'docs/a/b.md')).toBe('docs');
    expect(linkEntryOf(d, 'src\\lnk')).toBe('src/lnk');
    expect(linkEntryOf(d, 'src/plain.ts')).toBeNull();
    expect(linkEntryOf(d, 'src/missing/x.ts')).toBeNull();
    expect(linkEntryOf(d, '../x')).toBeNull();
  });

  it('removeLinkEntries removes each link once and never writes outside', () => {
    const d = draft();
    const outside = draft();
    writeFileSync(join(outside, 'keep.txt'), 'keep');
    junctionTo(d, 'docs', outside);
    mkdirSync(join(d, 'src'));
    junctionTo(d, 'src/lnk', outside);
    writeFileSync(join(d, 'src/ok.ts'), 'ok');
    const removed = removeLinkEntries(d, ['docs/a.md', 'docs/b.md', 'src/lnk', 'src/ok.ts']);
    expect(removed.sort()).toEqual(['docs', 'src/lnk']);
    expect(existsSync(join(d, 'docs'))).toBe(false);
    expect(existsSync(join(d, 'src/lnk'))).toBe(false);
    expect(readFileSync(join(outside, 'keep.txt'), 'utf8')).toBe('keep');
    expect(readFileSync(join(d, 'src/ok.ts'), 'utf8')).toBe('ok');
    expect(removeLinkEntries(d, ['docs/a.md'])).toEqual([]);
  });
});
