import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Хранилище ключей провайдеров: данные временного файла сбрасываются на диск (fsync) ДО
 * переименования, после него — каталог (POSIX). Без этого жёсткое выключение оставляло `.enc`
 * файлом из нулей, а `readKeyStore` на нём отдаёт `{}`: пропадали все ключи. Подмена — только
 * `node:fs` (запись событий, настоящие вызовы идут дальше); писатель — настоящий.
 */
const events = vi.hoisted(() => [] as string[]);
const faults = vi.hoisted(() => ({ fsync: undefined as string | undefined }));
const DIR_FD = vi.hoisted(() => 987654);

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const isDir = (path: unknown): boolean => {
    try {
      return actual.statSync(String(path)).isDirectory();
    } catch {
      return false;
    }
  };
  const patched = {
    ...actual,
    openSync: ((path: string, ...rest: unknown[]) =>
      isDir(path)
        ? DIR_FD
        : (actual.openSync as (...args: unknown[]) => number)(
            path,
            ...rest,
          )) as typeof actual.openSync,
    closeSync: ((fd: number) =>
      fd === DIR_FD ? undefined : actual.closeSync(fd)) as typeof actual.closeSync,
    fsyncSync: ((fd: number) => {
      events.push(fd === DIR_FD ? 'fsync:dir' : 'fsync:file');
      if (faults.fsync) throw Object.assign(new Error(faults.fsync), { code: faults.fsync });
      if (fd !== DIR_FD) actual.fsyncSync(fd);
    }) as typeof actual.fsyncSync,
    renameSync: ((from: string, to: string) => {
      events.push('rename');
      actual.renameSync(from, to);
    }) as typeof actual.renameSync,
  };
  return { ...patched, default: patched };
});

const { mkdtempSync, rmSync, readdirSync } =
  await vi.importActual<typeof import('node:fs')>('node:fs');
const { join } = await import('node:path');
const { tmpdir } = await import('node:os');
const { getStoredKey, setStoredKey } = await import('./provider-keys.ts');

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'cc-keys-durable-'));
  events.length = 0;
  faults.fsync = undefined;
});
afterEach(() => {
  vi.unstubAllGlobals();
  rmSync(dir, { recursive: true, force: true });
});

describe('F-16 хранилище ключей: данные на диске до переименования', () => {
  it('ключевой файл и `.enc`: fsync файла идёт раньше переименования, ключ читается', () => {
    expect(setStoredKey(dir, 'anthropic', 'sk-abcdefghijkl')).toBe(true);
    const rename = events.indexOf('rename');
    expect(rename).toBeGreaterThan(0);
    // ключевая фраза (fsync) → зашифрованный файл (fsync) → переименование
    expect(events.slice(0, rename).filter((event) => event === 'fsync:file')).toHaveLength(2);
    expect(getStoredKey(dir, 'anthropic')).toBe('sk-abcdefghijkl');
  });

  it('POSIX: после переименования сбрасывается каталог', () => {
    vi.stubGlobal('process', Object.create(process, { platform: { value: 'linux' } }));
    setStoredKey(dir, 'anthropic', 'sk-abcdefghijkl');
    const rename = events.indexOf('rename');
    expect(events.slice(rename + 1)).toEqual(['fsync:dir']);
  });

  it('Windows: каталог не сбрасывается', () => {
    vi.stubGlobal('process', Object.create(process, { platform: { value: 'win32' } }));
    setStoredKey(dir, 'anthropic', 'sk-abcdefghijkl');
    expect(events).not.toContain('fsync:dir');
  });

  it('том не умеет fsync (ENOTSUP): ключ всё равно сохранён', () => {
    faults.fsync = 'ENOTSUP';
    expect(setStoredKey(dir, 'anthropic', 'sk-abcdefghijkl')).toBe(true);
    expect(getStoredKey(dir, 'anthropic')).toBe('sk-abcdefghijkl');
  });

  it('EIO: запись падает, переименования нет, `.tmp` не остаётся', () => {
    setStoredKey(dir, 'anthropic', 'sk-abcdefghijkl');
    events.length = 0;
    faults.fsync = 'EIO';
    expect(() => setStoredKey(dir, 'openai', 'sk-zyxwvutsrqpo')).toThrow(/EIO/);
    expect(events).not.toContain('rename');
    expect(readdirSync(dir).filter((name) => name.includes('.tmp'))).toEqual([]);
    faults.fsync = undefined;
    expect(getStoredKey(dir, 'anthropic')).toBe('sk-abcdefghijkl');
  });
});
