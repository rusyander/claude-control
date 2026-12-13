import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SentOnce } from './sent-once.ts';

describe('SentOnce — метки отправленных слов', () => {
  let dir: string;
  let file: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'cc-sent-once-'));
    file = join(dir, 'sent-once.json');
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('без файла — память процесса: запомненная метка есть, чужой нет', () => {
    const marks = new SentOnce();
    marks.remember('a');
    expect(marks.has('a')).toBe(true);
    expect(marks.has('b')).toBe(false);
  });

  it('с файлом метка переживает новый процесс', () => {
    const first = new SentOnce(file);
    first.remember('m-1');
    first.remember('m-2');
    const restarted = new SentOnce(file);
    expect(restarted.has('m-1')).toBe(true);
    expect(restarted.has('m-2')).toBe(true);
    expect(restarted.has('m-3')).toBe(false);
  });

  it('битый или чужой файл — пустая память, а не падение', () => {
    writeFileSync(file, '{ not json');
    expect(new SentOnce(file).has('x')).toBe(false);
    writeFileSync(file, JSON.stringify({ ids: 5 }));
    expect(new SentOnce(file).has('x')).toBe(false);
    writeFileSync(file, JSON.stringify(['ok', 7, null]));
    const marks = new SentOnce(file);
    expect(marks.has('ok')).toBe(true);
    expect(marks.has('7')).toBe(false);
  });

  it('потолок держится и после перезапуска: старейшие уходят первыми', () => {
    const marks = new SentOnce(file, 3);
    for (const id of ['a', 'b', 'c', 'd']) marks.remember(id);
    const restarted = new SentOnce(file, 3);
    expect(['a', 'b', 'c', 'd'].map((id) => restarted.has(id))).toEqual([false, true, true, true]);
  });

  it('недоступный для записи файл не роняет отправку: метка остаётся в памяти', () => {
    // Родитель пути — обычный файл: ни создать папку, ни записать нельзя.
    const blocker = join(dir, 'blocker');
    writeFileSync(blocker, '');
    const marks = new SentOnce(join(blocker, 'x.json'));
    expect(() => marks.remember('m')).not.toThrow();
    expect(marks.has('m')).toBe(true);
  });
});
