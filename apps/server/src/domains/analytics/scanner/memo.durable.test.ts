import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Память разбора пишется «временный файл + переименование»: данные временного файла
 * сбрасываются на диск (`FileHandle.sync`) ДО переименования. Подмена — только граница
 * `node:fs/promises` (запись событий, настоящие вызовы идут дальше); писатель — настоящий.
 */
const events = vi.hoisted(() => [] as string[]);
const faults = vi.hoisted(() => ({ sync: undefined as string | undefined }));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    open: (async (...args: Parameters<typeof actual.open>) => {
      const handle = await actual.open(...args);
      const sync = handle.sync.bind(handle);
      handle.sync = async () => {
        events.push('sync');
        if (faults.sync) throw Object.assign(new Error(faults.sync), { code: faults.sync });
        await sync();
      };
      return handle;
    }) as typeof actual.open,
    rename: (async (from: string, to: string) => {
      events.push('rename');
      await actual.rename(from, to);
    }) as typeof actual.rename,
  };
});

const { mkdtempSync, rmSync, readdirSync } =
  await vi.importActual<typeof import('node:fs')>('node:fs');
const { join } = await import('node:path');
const { tmpdir } = await import('node:os');
const { openMemoStore } = await import('./memo.ts');

const file = { path: join(tmpdir(), 'x.jsonl'), mtimeMs: 1, size: 1 };
const facts = { titles: [] as Array<[string, string]>, tools: [], answers: [] };

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'cc-memo-durable-'));
  events.length = 0;
  faults.sync = undefined;
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('память разбора: данные на диске до переименования', () => {
  it('F-16 sync временного файла идёт раньше переименования, память читается', async () => {
    const store = openMemoStore(dir, 'ns');
    await store.save(file, facts);
    await store.flush();
    expect(events).toEqual(['sync', 'rename']);
    expect(await store.load(file)).toEqual(facts);
  });

  it('F-139 том не умеет fsync (EINVAL): память всё равно записана', async () => {
    faults.sync = 'EINVAL';
    const store = openMemoStore(dir, 'ns');
    await store.save(file, facts);
    await store.flush();
    expect(events).toEqual(['sync', 'rename']);
    expect(await store.load(file)).toEqual(facts);
  });

  it('F-139 EIO: переименования нет, `.tmp` убран, обход не падает', async () => {
    faults.sync = 'EIO';
    const store = openMemoStore(dir, 'ns');
    await store.save(file, facts);
    await store.flush();
    expect(events).toEqual(['sync']);
    expect(readdirSync(dir, { recursive: true })).not.toEqual(
      expect.arrayContaining([expect.stringMatching(/\.tmp$/)]),
    );
    expect(await store.load(file)).toBeUndefined();
  });
});
