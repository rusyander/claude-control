import {
  appendFileSync,
  readFileSync,
  renameSync,
  rmSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { newId } from '../lib/ids/uuidv7.ts';
import { fakeClock, tempDir } from './__fixtures__/journal-harness.ts';
import { genesisHash } from './line.ts';
import { forgetParsedJournals, readJournalLines } from './read-lines.ts';
import { openWriter } from './writer.ts';
import { NO_MASK, TASK_FILES } from './journal.types.ts';

/**
 * Дочитывание журнала (ts-s-01e: панель опрашивала вид задачи, ядро на каждый опрос разбирало
 * весь журнал заново, цикл событий стоял секундами). Начало, разобранное раньше, берётся из
 * памяти, пока последняя разобранная строка лежит на своём месте в том же файле; иначе журнал
 * читается целиком. Порча начала «на месте» дочитывание не видит — по ней тесты и узнают, что
 * начало действительно не перечитывалось.
 */

afterEach(() => forgetParsedJournals());

function journalOf(count: number) {
  const dir = tempDir('read-inc-');
  const taskId = newId();
  const writer = openWriter(dir, {
    taskId,
    clock: fakeClock(),
    mask: NO_MASK,
    nextSeq: 1,
    lastHash: genesisHash(taskId),
    holdsLease: () => true,
  });
  for (let i = 0; i < count; i += 1) {
    writer.append({ kind: 'error', actor: 'core', data: { code: `c${i}`, detail: '' } });
  }
  writer.close();
  const path = join(dir, TASK_FILES.journal);
  const raw = readFileSync(path, 'utf8').split('\n').filter(Boolean);
  return { dir, taskId, path, raw, text: (lines: string[]) => `${lines.join('\n')}\n` };
}

/** Тот же журнал, прочитанный с нуля, — эталон для дочитанного. */
function fresh(dir: string, taskId: string) {
  forgetParsedJournals();
  return readJournalLines(dir, taskId);
}

/** Порча первой строки без смены длины: `c0` → `x0`; разбор целиком её увидит (код другой). */
function spoilFirstInPlace(path: string): void {
  const body = readFileSync(path, 'utf8');
  const at = body.indexOf('"c0"');
  writeFileSync(path, `${body.slice(0, at)}"x0"${body.slice(at + 4)}`);
}

const codes = (r: ReturnType<typeof readJournalLines>) =>
  r.lines.map((l) => (l.data as { code: string }).code);

describe('journal reader reads only the appended tail', () => {
  it('appended lines continue seq and the hash chain exactly as a full read', () => {
    const { dir, taskId, path, raw, text } = journalOf(4);
    writeFileSync(path, text(raw.slice(0, 2)));
    expect(readJournalLines(dir, taskId).lines.map((l) => l.seq)).toEqual([1, 2]);
    appendFileSync(path, text(raw.slice(2)));
    const tail = readJournalLines(dir, taskId);
    const full = fresh(dir, taskId);
    expect(tail.lines.map((l) => l.seq)).toEqual([1, 2, 3, 4]);
    expect(tail.lines).toEqual(full.lines);
    expect(tail.hashes).toEqual(full.hashes);
    expect(tail.lastHash).toBe(full.lastHash);
    expect(tail.tornBytes).toBe(0);
  });

  it('the parsed prefix is not re-read: a spoiled first line stays unseen while the last line holds', () => {
    const { dir, taskId, path, raw, text } = journalOf(3);
    writeFileSync(path, text(raw.slice(0, 1)));
    readJournalLines(dir, taskId);
    appendFileSync(path, text(raw.slice(1, 2)));
    readJournalLines(dir, taskId);
    spoilFirstInPlace(path);
    appendFileSync(path, text(raw.slice(2)));
    expect(codes(readJournalLines(dir, taskId))).toEqual(['c0', 'c1', 'c2']);
    expect(codes(fresh(dir, taskId))).toEqual(['x0', 'c1', 'c2']);
  });

  it('a torn tail is skipped and counted, then read once its line is complete', () => {
    const { dir, taskId, path, raw, text } = journalOf(3);
    writeFileSync(path, text(raw.slice(0, 2)));
    readJournalLines(dir, taskId);
    const half = raw[2]!.slice(0, 20);
    appendFileSync(path, half);
    const torn = readJournalLines(dir, taskId);
    expect(torn.lines.map((l) => l.seq)).toEqual([1, 2]);
    expect(torn.tornBytes).toBe(Buffer.byteLength(half));
    appendFileSync(path, `${raw[2]!.slice(20)}\n`);
    const whole = readJournalLines(dir, taskId);
    expect(whole.tornBytes).toBe(0);
    expect(whole.hashes).toEqual(fresh(dir, taskId).hashes);
  });

  it('the last parsed line changed in place: the whole journal is read again', () => {
    const { dir, taskId, path, raw, text } = journalOf(3);
    readJournalLines(dir, taskId);
    writeFileSync(path, text([raw[0]!, raw[1]!, raw[2]!.replace('"c2"', '"z2"')]));
    expect(codes(readJournalLines(dir, taskId))).toEqual(['c0', 'c1', 'z2']);
  });

  it('a journal cut below the parsed end (restored copy) is read again from the start', () => {
    const { dir, taskId, path, raw } = journalOf(3);
    readJournalLines(dir, taskId);
    truncateSync(path, Buffer.byteLength(`${raw[0]}\n`));
    const cut = readJournalLines(dir, taskId);
    expect(cut.lines.map((l) => l.seq)).toEqual([1]);
    expect(cut.lastHash).toBe(fresh(dir, taskId).lastHash);
  });

  it('another file put in its place is read whole even with the last line where it was', () => {
    const { dir, taskId, path, raw, text } = journalOf(3);
    readJournalLines(dir, taskId);
    const spoiled = text(raw).replace('"c0"', '"x0"');
    writeFileSync(`${path}.new`, spoiled);
    renameSync(`${path}.new`, path);
    expect(codes(readJournalLines(dir, taskId))).toEqual(['x0', 'c1', 'c2']);
  });

  it('a parse error keeps the parsed prefix: the repaired journal continues from it', () => {
    const { dir, taskId, path, raw, text } = journalOf(3);
    writeFileSync(path, text(raw.slice(0, 2)));
    readJournalLines(dir, taskId);
    appendFileSync(path, `${raw[2]}\nnot json\n`);
    expect(() => readJournalLines(dir, taskId)).toThrow(/line 4: not JSON/);
    truncateSync(path, Buffer.byteLength(text(raw.slice(0, 2))));
    appendFileSync(path, text(raw.slice(2)));
    const repaired = readJournalLines(dir, taskId);
    expect(repaired.lines.map((l) => l.seq)).toEqual([1, 2, 3]);
    expect(repaired.hashes).toEqual(fresh(dir, taskId).hashes);
  });

  it('a gone journal reads empty and drops its parsed prefix', () => {
    const { dir, taskId, path, raw, text } = journalOf(2);
    readJournalLines(dir, taskId);
    rmSync(path);
    expect(readJournalLines(dir, taskId)).toEqual({
      lines: [],
      hashes: [],
      lastHash: genesisHash(taskId),
      tornBytes: 0,
    });
    writeFileSync(path, text(raw.slice(0, 1)));
    expect(readJournalLines(dir, taskId).lines.map((l) => l.seq)).toEqual([1]);
  });

  it('a caller changing what it got does not change what the next caller gets', () => {
    const { dir, taskId } = journalOf(2);
    const first = readJournalLines(dir, taskId);
    first.lines.pop();
    first.hashes.length = 0;
    expect(() => {
      (first.lines[0] as { seq: number }).seq = 9;
    }).toThrow(TypeError);
    const second = readJournalLines(dir, taskId);
    expect(second.lines.map((l) => l.seq)).toEqual([1, 2]);
    expect(second.hashes).toHaveLength(2);
  });

  it('only the 16 most recent journals stay parsed: the oldest is read whole again', () => {
    const journals = Array.from({ length: 17 }, () => journalOf(2));
    for (const j of journals) readJournalLines(j.dir, j.taskId);
    const oldest = journals[0]!;
    const newest = journals[16]!;
    spoilFirstInPlace(oldest.path);
    spoilFirstInPlace(newest.path);
    expect(codes(readJournalLines(oldest.dir, oldest.taskId))).toEqual(['x0', 'c1']);
    expect(codes(readJournalLines(newest.dir, newest.taskId))).toEqual(['c0', 'c1']);
  });
});
