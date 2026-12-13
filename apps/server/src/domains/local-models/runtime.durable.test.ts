import { afterEach, describe, expect, it, vi } from 'vitest';
import { pathToFileURL } from 'node:url';

/**
 * Установка сервера моделей: каталог сборки переносится переименованием, метка сборки внутри него
 * пишется долговечно — fsync файла раньше её переименования. Подмена — только `node:fs` (запись
 * порядка событий, настоящие вызовы идут дальше); установка, скачивание, сверка — настоящие, сеть
 * и распаковка архива — стенд.
 */
const events = vi.hoisted(() => [] as string[]);

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const patched = {
    ...actual,
    fsyncSync: ((fd: number) => {
      events.push('fsync');
      actual.fsyncSync(fd);
    }) as typeof actual.fsyncSync,
    renameSync: ((from: string, to: string) => {
      events.push('rename');
      actual.renameSync(from, to);
    }) as typeof actual.renameSync,
  };
  return { ...patched, default: patched };
});

const { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } =
  await vi.importActual<typeof import('node:fs')>('node:fs');
const { join, resolve } = await import('node:path');
const { tmpdir } = await import('node:os');
const { LocalJobs } = await import('./jobs.ts');
const { localPaths } = await import('./paths.ts');
const { installPanelRuntime, loadRelease } = await import('./runtime.ts');

interface Stubs {
  sha256Of: (data: Buffer) => string;
  fakeNet: (spec: Record<string, unknown>) => {
    fetchImpl: (url: string, init?: RequestInit) => Promise<Response>;
  };
}
const REPO = resolve(import.meta.dirname, '..', '..', '..', '..', '..');
const stubs = (await import(
  pathToFileURL(join(REPO, 'tools', 'qa', 'stub-llama.mjs')).href
)) as Stubs;

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('F-16 метка сборки llama.cpp: данные на диске до переименования', () => {
  it('после переноса каталога: fsync метки идёт раньше её переименования', async () => {
    const root = mkdtempSync(join(tmpdir(), 'cc-runtime-durable-'));
    dirs.push(root);
    const paths = localPaths(root, {});
    const release = loadRelease();
    const assets = {
      'llama-b11583-bin-win-cuda-13.4-x64.zip': Buffer.from('server-archive'),
      'cudart-llama-bin-win-cuda-13.4-x64.zip': Buffer.from('cudart-archive'),
    };
    const net = stubs.fakeNet({ release: { ...release, assets } });
    const jobs = new LocalJobs();
    const job = jobs.start('model', 'x', async (handle) => {
      await installPanelRuntime({
        paths,
        os: 'win32',
        cpu: 'x64',
        gpus: [{ vendor: 'nvidia' }],
        cuda: [13, 4],
        release,
        handle,
        fetchImpl: net.fetchImpl,
        extract: async (archive: string, dest: string) => {
          mkdirSync(dest, { recursive: true });
          writeFileSync(
            join(dest, archive.includes('cudart') ? 'cudart64_13.dll' : 'llama-server.exe'),
            'x',
          );
        },
      });
    });
    const deadline = Date.now() + 10_000;
    while (job.state === 'running') {
      if (Date.now() > deadline) throw new Error('job still running');
      await new Promise((resolveWait) => setTimeout(resolveWait, 10));
    }
    expect(job.state).toBe('done');

    // Скачивание переименовывает свои `.part`; последние два переименования — каталог сборки,
    // затем метка внутри него: перед меткой — fsync её данных.
    const passportMove = events.lastIndexOf('rename');
    const dirMove = events.lastIndexOf('rename', passportMove - 1);
    expect(dirMove).toBeGreaterThanOrEqual(0);
    expect(passportMove).toBeGreaterThan(dirMove);
    expect(events.slice(dirMove + 1, passportMove)).toContain('fsync');
    const passport = JSON.parse(
      readFileSync(join(paths.runtime, 'llama-b11583', 'agentdeck-release.json'), 'utf8'),
    ) as { tag: string };
    expect(passport.tag).toBe('b11583');
  });
});
