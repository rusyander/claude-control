import { mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { builtinKitDir } from './service.ts';

/**
 * read-discipline: чтение, обрезанное самим CLI по лимиту токенов, и чтение с отступом без лимита.
 *
 * CLI обрезает большой файл, сообщает «showing lines 1-214 of 292» и сам просит следующую страницу.
 * Раньше такое чтение записывалось как чтение целого файла, и страницу, о которой просит само CLI,
 * страж отказывал как повтор. Теперь покрытие считается по показанным строкам (уведомление
 * `read_truncation_notice`, связь по id вызова), а чтение с отступом без лимита покрывает файл от
 * этой строки до конца, не весь. Тот же самый запрос остаётся повтором. Функция страж — настоящий
 * модуль набора; подменён только транскрипт во временной папке.
 *
 * @covers assets/kit/agentdeck-kit/hooks/lib/read-discipline.mjs
 */

type Guard = { default: (input: unknown) => unknown };
const guard = (await import(
  pathToFileURL(join(builtinKitDir(), 'hooks', 'lib', 'read-discipline.mjs')).href
)) as Guard;

describe('read-discipline: обрезанное CLI чтение и чтение с отступом', () => {
  const root = mkdtempSync(join(tmpdir(), 'kit-read-cut-'));
  afterAll(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, 'doc.md');
  writeFileSync(file, 'x\n'.repeat(300));
  const old = new Date(Date.now() - 3_600_000);
  utimesSync(file, old, old);

  let n = 0;
  const at = (ms: number) => new Date(Date.now() + ms).toISOString();
  const id = () => `toolu_cut_${++n}`;
  const prompt = (text: string) => ({
    type: 'user',
    timestamp: at(-120_000),
    message: { role: 'user', content: text },
  });
  const read = (toolId: string, input: object) => ({
    type: 'assistant',
    timestamp: at(-60_000),
    message: {
      role: 'assistant',
      content: [{ type: 'tool_use', id: toolId, name: 'Read', input }],
    },
  });
  const result = (toolId: string, content: string) => ({
    type: 'user',
    timestamp: at(-59_000),
    message: {
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: toolId, content, is_error: false }],
    },
  });
  // Форма записи снята с живого транскрипта.
  const truncated = (toolId: string, from: number, to: number, total: number) => ({
    type: 'attachment',
    timestamp: at(-58_000),
    attachment: {
      type: 'read_truncation_notice',
      toolUseID: toolId,
      banner: `[Truncated: PARTIAL view — ${file}: showing lines ${from}-${to} of ${total} total (11585 tokens, cap 10000). Call Read with offset=${to + 1} limit=${to - from + 1} for the next page, or Grep to find a specific section.]`,
    },
  });
  // Второй баннер того же уведомления (CLI 2.1.322): файл с очень длинными строками обрезан по
  // символам, виден только кусок первой строки, постранично файл не читается.
  const cutByChars = (toolId: string) => ({
    type: 'attachment',
    timestamp: at(-58_000),
    attachment: {
      type: 'read_truncation_notice',
      toolUseID: toolId,
      banner: `[Truncated: PARTIAL view — ${file}: showing the first 8503 of 200133 characters (cap 10000 tokens); this file has very long lines and cannot be paginated by line. Do NOT answer from this page alone.]`,
    },
  });
  const ask = (name: string, records: object[], toolInput: object) => {
    const tp = join(root, `${name}.jsonl`);
    writeFileSync(tp, records.map((r) => JSON.stringify(r)).join('\n') + '\n');
    return guard.default({
      tool_name: 'Read',
      tool_input: toolInput,
      cwd: root,
      transcript_path: tp,
    });
  };

  it('следующая страница после обрезки CLI — не повтор', () => {
    const a = id();
    const history = [
      prompt('сделай'),
      read(a, { file_path: file }),
      result(a, 'строки 1-214'),
      truncated(a, 1, 214, 300),
    ];
    expect(ask('next-page', history, { file_path: file, offset: 215, limit: 86 })).toBeNull();
  });

  it('показанные строки и тот же запрос целиком остаются повтором', () => {
    const a = id();
    const history = [
      prompt('сделай'),
      read(a, { file_path: file }),
      result(a, 'строки 1-214'),
      truncated(a, 1, 214, 300),
    ];
    expect(ask('shown', history, { file_path: file, offset: 10, limit: 20 })).not.toBeNull();
    expect(ask('same', history, { file_path: file })).not.toBeNull();
  });

  it('текст отказа называет показанный диапазон без лишней строки: 1-214, а не 1-215; обрезка по знакам — одна строка', () => {
    const a = id();
    const history = [
      prompt('сделай'),
      read(a, { file_path: file }),
      result(a, 'строки 1-214'),
      truncated(a, 1, 214, 300),
    ];
    const lines = ask('range-text', history, { file_path: file, offset: 10, limit: 20 }) as {
      reason: string;
    };
    expect(lines.reason).toContain('(lines 1-214)');
    const b = id();
    const chars = [
      prompt('сделай'),
      read(b, { file_path: file }),
      result(b, 'начало первой строки'),
      cutByChars(b),
    ];
    const first = ask('range-chars', chars, { file_path: file }) as { reason: string };
    expect(first.reason).toContain('(lines 1-1)');
  });

  it('уведомление другого чтения не сужает покрытие: файл прочитан целиком — повтор', () => {
    const a = id();
    const other = id();
    const history = [
      prompt('сделай'),
      read(a, { file_path: file }),
      result(a, 'весь файл'),
      truncated(other, 1, 214, 300),
    ];
    expect(ask('foreign', history, { file_path: file, offset: 215, limit: 86 })).not.toBeNull();
  });

  it('чтение обрезано по символам: строки со второй модель не видела — не повтор, тот же запрос — повтор', () => {
    const a = id();
    const history = [
      prompt('сделай'),
      read(a, { file_path: file }),
      result(a, 'начало первой строки'),
      cutByChars(a),
    ];
    expect(ask('chars-next', history, { file_path: file, offset: 2, limit: 5 })).toBeNull();
    expect(ask('chars-same', history, { file_path: file })).not.toBeNull();
  });

  it('читали с 215-й строки до конца: начало файла — не повтор, кусок внутри — повтор', () => {
    const a = id();
    const history = [
      prompt('сделай'),
      read(a, { file_path: file, offset: 215 }),
      result(a, 'строки с 215 до конца'),
    ];
    expect(ask('tail-head', history, { file_path: file, offset: 1, limit: 100 })).toBeNull();
    expect(ask('tail-whole', history, { file_path: file })).toBeNull();
    expect(ask('tail-inside', history, { file_path: file, offset: 230, limit: 20 })).not.toBeNull();
  });
});
