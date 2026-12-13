import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Запись «временный файл + переименование» должна сбрасывать данные на диск (fsync) ДО
 * переименования, а на POSIX после него — ещё и каталог. Ловится подменой `node:fs`: настоящие
 * вызовы идут дальше, порядок событий записывается. Каждый писатель панели, которого журнал
 * изменений называет «долговечным», вызывается настоящим кодом по временному каталогу.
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
      if (faults.fsync) {
        throw Object.assign(new Error(faults.fsync), { code: faults.fsync });
      }
      if (fd !== DIR_FD) actual.fsyncSync(fd);
    }) as typeof actual.fsyncSync,
    renameSync: ((from: string, to: string) => {
      events.push('rename');
      actual.renameSync(from, to);
    }) as typeof actual.renameSync,
  };
  return { ...patched, default: patched };
});

const { mkdtempSync, rmSync, readFileSync, readdirSync, writeFileSync, mkdirSync } =
  await vi.importActual<typeof import('node:fs')>('node:fs');
const { join } = await import('node:path');
const { tmpdir } = await import('node:os');
const { writeJsonFile, writeTextFile } = await import('./safe-io.ts');
const { writeSnapshotIfChanged } = await import('../app-store/settings-snapshot.ts');
const { createChat, patchChat, readChat } =
  await import('../../domains/provider-chat/store/store.ts');
const { createCoreChatBook } = await import('../../domains/chat/core-run/core-chat-book.ts');
const { OWNER_BRIEF, writeOwnerBrief } =
  await import('../../domains/chat/owner-brief/owner-brief.ts');
const { OWNER_REQUEST_END, OWNER_REQUEST_HEADER, ownerCoverageLine } =
  await import('@agentdeck/contracts/quality-floor');
const { createBudgetRelay } = await import('../../domains/platform/contours/budget-relay.ts');

/** Каждому переименованию предшествует fsync файла, начатый после прошлого переименования. */
function expectFsyncBeforeEveryRename(): void {
  expect(events).toContain('rename');
  let synced = false;
  for (const event of events) {
    if (event === 'fsync:file') synced = true;
    if (event === 'rename') {
      expect(synced, `переименование без fsync файла: ${events.join(' > ')}`).toBe(true);
      synced = false;
    }
  }
}

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'cc-durable-writers-'));
  events.length = 0;
  faults.fsync = undefined;
});
afterEach(() => {
  vi.unstubAllGlobals();
  rmSync(dir, { recursive: true, force: true });
});

describe('писатели панели: fsync перед переименованием', () => {
  it('F-16 история чата другого CLI (store.ts)', () => {
    createChat(dir, 'codex', { id: 'one', title: 'Проба' });
    events.length = 0;
    patchChat(dir, 'codex', 'one', { title: 'Новое имя' });
    expectFsyncBeforeEveryRename();
    expect(readChat(dir, 'codex', 'one')?.title).toBe('Новое имя');
  });

  it('F-16 книга чатов ядра (core-chat-book.ts)', () => {
    const file = join(dir, 'book', 'core-chat-book.json');
    createCoreChatBook(file).set('chat1', { taskId: 't1', stepId: 's1' });
    expectFsyncBeforeEveryRename();
    expect(JSON.parse(readFileSync(file, 'utf8')).chat1.taskId).toBe('t1');
  });

  it('F-16 записка владельца (owner-brief.ts)', () => {
    const cwd = join(dir, 'proj');
    mkdirSync(cwd, { recursive: true });
    const task = [
      OWNER_REQUEST_HEADER,
      '[owner message 1 of 1]\n\nслова владельца',
      OWNER_REQUEST_END,
      ownerCoverageLine(),
    ].join('\n\n');
    expect(writeOwnerBrief(cwd, { task, group: 'g1', sieves: 'сито' })).toBe(OWNER_BRIEF);
    expectFsyncBeforeEveryRename();
  });

  it('F-16 курсор бюджета (budget-relay.ts)', async () => {
    const statePath = join(dir, 'state', 'contour-notices.json');
    const relay = createBudgetRelay({
      contours: {
        notices: async () => [
          {
            seq: 1,
            at: '2026-11-02T10:00:00.000Z',
            platformId: 'dev',
            platformTitle: 'Dev',
            level: 'near',
            share: 0.9,
          },
        ],
      },
      statePath,
      deliver: () => undefined,
      log: () => undefined,
    });
    await relay.tick();
    expectFsyncBeforeEveryRename();
    expect(JSON.parse(readFileSync(statePath, 'utf8')).seq).toBe(1);
  });

  it('F-16 снимок настроек (settings-snapshot.ts)', () => {
    expect(writeSnapshotIfChanged(dir, '{"a":1}\n')).toBe(true);
    expectFsyncBeforeEveryRename();
    expect(readFileSync(join(dir, 'settings-snapshot.json'), 'utf8')).toBe('{"a":1}\n');
  });
});

describe('общий слой записи: каталог и отказы fsync', () => {
  it('F-373 F-375 POSIX: после переименования сбрасывается и каталог', () => {
    vi.stubGlobal('process', Object.create(process, { platform: { value: 'linux' } }));
    writeTextFile(join(dir, 'a.json'), 'x');
    expect(events).toEqual(['fsync:file', 'rename', 'fsync:dir']);
  });

  it('F-373 Windows: каталог не сбрасывается (открыть каталог как файл нельзя)', () => {
    vi.stubGlobal('process', Object.create(process, { platform: { value: 'win32' } }));
    writeTextFile(join(dir, 'a.json'), 'x');
    expect(events).toEqual(['fsync:file', 'rename']);
  });

  it.each(['EINVAL', 'ENOTSUP', 'ENOSYS'])(
    'F-139 F-140 fsync отдаёт %s: файловая система не умеет — запись проходит',
    (code) => {
      const path = join(dir, 'settings.json');
      writeFileSync(path, 'OLD\n');
      faults.fsync = code;
      writeTextFile(path, 'NEW\n');
      writeJsonFile(join(dir, 'b.json'), { n: 1 });
      expect(readFileSync(path, 'utf8')).toBe('NEW\n');
      expect(JSON.parse(readFileSync(join(dir, 'b.json'), 'utf8'))).toEqual({ n: 1 });
    },
  );

  it('F-139 F-374 fsync отдаёт EIO: запись падает, прежний файл цел, `.tmp-*` убран', () => {
    const path = join(dir, 'settings.json');
    writeFileSync(path, 'OLD\n');
    faults.fsync = 'EIO';
    expect(() => writeTextFile(path, 'NEW\n')).toThrow(/EIO/);
    expect(readFileSync(path, 'utf8')).toBe('OLD\n');
    expect(readdirSync(dir)).toEqual(['settings.json']);
    expect(events).not.toContain('rename');
  });
});
