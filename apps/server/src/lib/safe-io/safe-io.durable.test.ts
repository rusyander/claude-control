import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Mock } from 'vitest';

/**
 * Атомарная запись должна пережить жёсткую перезагрузку: данные временного файла сбрасываются на
 * диск (fsync) ДО переименования. Иначе NTFS сохраняет переименование, а данные — нет, и цель
 * остаётся файлом из одних нулей. Порядок вызовов — единственное, что видно без выдёргивания
 * питания, поэтому проверяется он: на любой ОС.
 */
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    default: actual,
    fsyncSync: vi.fn(actual.fsyncSync),
    renameSync: vi.fn(actual.renameSync),
  };
});

const fs = await import('node:fs');
const { mkdtempSync, rmSync, readFileSync } =
  await vi.importActual<typeof import('node:fs')>('node:fs');
const { join } = await import('node:path');
const { tmpdir } = await import('node:os');
const { writeJsonFile, writeTextFile } = await import('./safe-io.ts');

const fsyncMock = fs.fsyncSync as unknown as Mock;
const renameMock = fs.renameSync as unknown as Mock;

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'cc-safe-io-durable-'));
  fsyncMock.mockClear();
  renameMock.mockClear();
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('атомарная запись: данные на диске до переименования', () => {
  it('JSON: fsync временного файла идёт раньше переименования в цель', () => {
    const path = join(dir, 'group.tests.json');
    writeJsonFile(path, { version: 1, cases: [] });

    expect(fsyncMock).toHaveBeenCalledTimes(1);
    expect(renameMock).toHaveBeenCalledTimes(1);
    expect(fsyncMock.mock.invocationCallOrder[0]).toBeLessThan(
      renameMock.mock.invocationCallOrder[0] ?? 0,
    );
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ version: 1, cases: [] });
  });

  it('текст: то же для записи текста, содержимое цели — записанное', () => {
    const path = join(dir, 'settings.json');
    writeTextFile(path, '{"a":1}\n');

    expect(fsyncMock).toHaveBeenCalledTimes(1);
    expect(fsyncMock.mock.invocationCallOrder[0]).toBeLessThan(
      renameMock.mock.invocationCallOrder[0] ?? 0,
    );
    expect(readFileSync(path, 'utf8')).toBe('{"a":1}\n');
  });
});
