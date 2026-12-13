import fs, {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  applyRmSyncRepair,
  probeRmSync,
  PROBE_PREFIX,
  removePath,
  repairRmSync,
  REPAIRED,
  type RmSyncFn,
} from './rm-sync.mjs';

// Каталоги с «ü» нарочно: на сломанном Node именно они не удаляются. Уборка — fs.promises.rm,
// он исправен на всех версиях и не зависит от проверяемого кода.
const root = mkdtempSync(join(tmpdir(), 'fs-repair ü semantics-'));
afterAll(() => fs.promises.rm(root, { recursive: true, force: true }));

let dir = '';
let n = 0;
beforeEach(() => {
  n += 1;
  dir = join(root, `case-${n}-ü`);
  mkdirSync(dir);
});

const LINK_TYPE = process.platform === 'win32' ? 'junction' : 'dir';
const exists = (path: string): boolean => lstatSync(path, { throwIfNoEntry: false }) !== undefined;
const codeOf = (fn: () => void): string | undefined => {
  try {
    fn();
    return undefined;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code;
  }
};

function tree(base: string): string {
  mkdirSync(join(base, 'вложенный', 'глубже'), { recursive: true });
  writeFileSync(join(base, 'вложенный', 'глубже', 'f.txt'), 'x');
  writeFileSync(join(base, 'верх.txt'), 'x');
  return base;
}

/** Сломанный Node на исправной машине: «удаляет», ничего не удаляя и не бросая. */
const silentNoop: RmSyncFn = () => undefined;

describe('removePath — the fallback walk keeps fs.rmSync semantics', () => {
  it('missing path: ENOENT without force, silent with force', () => {
    const missing = join(dir, 'нет');
    expect(codeOf(() => removePath(missing))).toBe('ENOENT');
    expect(codeOf(() => removePath(missing, { force: true }))).toBeUndefined();
  });

  it('directory without recursive → ERR_FS_EISDIR (non-empty and empty), nothing removed', () => {
    const full = tree(join(dir, 'полный'));
    const empty = join(dir, 'пустой');
    mkdirSync(empty);
    expect(codeOf(() => removePath(full))).toBe('ERR_FS_EISDIR');
    expect(codeOf(() => removePath(empty, { force: true }))).toBe('ERR_FS_EISDIR');
    expect(existsSync(join(full, 'вложенный', 'глубже', 'f.txt'))).toBe(true);
    expect(existsSync(empty)).toBe(true);
  });

  it('recursive removes a non-ASCII tree; a file goes without options; Buffer and URL paths too', () => {
    const full = tree(join(dir, 'дерево'));
    removePath(full, { recursive: true });
    expect(exists(full)).toBe(false);

    const file = join(dir, 'файл.txt');
    writeFileSync(file, 'x');
    removePath(file);
    expect(exists(file)).toBe(false);

    const viaBuffer = join(dir, 'буфер.txt');
    writeFileSync(viaBuffer, 'x');
    removePath(Buffer.from(viaBuffer, 'utf8'));
    expect(exists(viaBuffer)).toBe(false);

    const viaUrl = tree(join(dir, 'адрес'));
    removePath(pathToFileURL(viaUrl), { recursive: true });
    expect(exists(viaUrl)).toBe(false);
  });

  it('a link to a directory removes the link, never the target (with and without recursive); a broken link goes too', () => {
    const target = tree(join(dir, 'цель'));
    const link = join(dir, 'ссылка');
    symlinkSync(target, link, LINK_TYPE);
    removePath(link);
    expect(exists(link)).toBe(false);
    expect(existsSync(join(target, 'вложенный', 'глубже', 'f.txt'))).toBe(true);

    // Ссылка внутри удаляемого дерева: цель вне дерева остаётся целой.
    const outer = join(dir, 'внешнее');
    mkdirSync(outer);
    symlinkSync(target, join(outer, 'внутри'), LINK_TYPE);
    removePath(outer, { recursive: true });
    expect(exists(outer)).toBe(false);
    expect(existsSync(join(target, 'верх.txt'))).toBe(true);

    const broken = join(dir, 'битая');
    symlinkSync(join(dir, 'нет-цели'), broken, LINK_TYPE);
    removePath(broken);
    expect(exists(broken)).toBe(false);
  });

  it.runIf(process.platform === 'win32')('a read-only file on Windows is removed', () => {
    const file = join(dir, 'только-чтение.txt');
    writeFileSync(file, 'x');
    chmodSync(file, 0o444);
    removePath(file);
    expect(exists(file)).toBe(false);
  });
});

describe('removePath — retries and races at the OS boundary', () => {
  // Занятый каталог и чужое удаление посреди обхода не вызвать по заказу: подменяется только
  // граница ОС — один системный вызов, всё остальное идёт по-настоящему.
  afterEach(() => {
    vi.restoreAllMocks();
  });
  const failing = (code: string, times: number, real: (path: fs.PathLike) => void) => {
    let left = times;
    return (path: fs.PathLike): void => {
      if (left > 0) {
        left -= 1;
        throw Object.assign(new Error(code), { code });
      }
      real(path);
    };
  };

  it('EBUSY on rmdir twice → retried within maxRetries and removed; past maxRetries the error surfaces', () => {
    const real = fs.rmdirSync.bind(fs);
    const busy = tree(join(dir, 'занят'));
    const spy = vi.spyOn(fs, 'rmdirSync').mockImplementation(failing('EBUSY', 2, real));
    removePath(busy, { recursive: true, maxRetries: 2, retryDelay: 1 });
    expect(exists(busy)).toBe(false);

    spy.mockImplementation(failing('EBUSY', 2, real));
    const again = tree(join(dir, 'снова'));
    expect(codeOf(() => removePath(again, { recursive: true, maxRetries: 1, retryDelay: 1 }))).toBe(
      'EBUSY',
    );
    spy.mockImplementation(failing('EBUSY', 1, real));
    expect(codeOf(() => removePath(again, { recursive: true, retryDelay: 1 }))).toBe('EBUSY');
  });

  it('a code Node does not retry (EACCES) surfaces on the first attempt', () => {
    const real = fs.unlinkSync.bind(fs);
    const file = join(dir, 'нельзя.txt');
    writeFileSync(file, 'x');
    const spy = vi.spyOn(fs, 'unlinkSync').mockImplementation(failing('EACCES', 1, real));
    expect(codeOf(() => removePath(file, { maxRetries: 5, retryDelay: 1 }))).toBe('EACCES');
    expect(spy).toHaveBeenCalledTimes(1);
    expect(exists(file)).toBe(true);
  });

  it('a busy root directory (EBUSY on its own rmdir) fails before any child is touched, as Node 22 does', () => {
    const real = fs.rmdirSync.bind(fs);
    const busy = tree(join(dir, 'чей-то-cwd'));
    vi.spyOn(fs, 'rmdirSync').mockImplementation((path) => {
      if (String(path) === busy) throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' });
      real(path);
    });
    expect(codeOf(() => removePath(busy, { recursive: true, maxRetries: 1, retryDelay: 1 }))).toBe(
      'EBUSY',
    );
    expect(existsSync(join(busy, 'верх.txt'))).toBe(true);
    expect(existsSync(join(busy, 'вложенный', 'глубже', 'f.txt'))).toBe(true);
  });

  it('a non-empty directory answered with EPERM on rmdir is walked like ENOTEMPTY, as Node rimraf does', () => {
    const real = fs.rmdirSync.bind(fs);
    const full = tree(join(dir, 'eperm-не-пуст'));
    // Часть систем отвечает «не пуст» кодом EPERM — Node и тогда обходит детей.
    vi.spyOn(fs, 'rmdirSync').mockImplementation((path) => {
      try {
        real(path);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOTEMPTY') throw error;
        throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
      }
    });
    removePath(full, { recursive: true });
    expect(exists(full)).toBe(false);
  });

  it('an entry removed by someone else mid-walk (ENOENT on unlink / rmdir) is not an error', () => {
    const full = tree(join(dir, 'гонка'));
    mkdirSync(join(full, 'пустой'));
    const realUnlink = fs.unlinkSync.bind(fs);
    const realRmdir = fs.rmdirSync.bind(fs);
    vi.spyOn(fs, 'unlinkSync').mockImplementation((path) => {
      realUnlink(path);
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    });
    vi.spyOn(fs, 'rmdirSync').mockImplementation((path) => {
      realRmdir(path);
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    });
    removePath(full, { recursive: true });
    expect(exists(full)).toBe(false);
  });
});

describe('repairRmSync — the wrapper over the original', () => {
  it('original silently leaves a non-ASCII file and tree → the wrapper removes them', () => {
    const repaired = repairRmSync(silentNoop);
    const file = join(dir, 'остался.txt');
    writeFileSync(file, 'x');
    repaired(file);
    expect(exists(file)).toBe(false);
    const full = tree(join(dir, 'осталось'));
    repaired(full, { recursive: true, force: true });
    expect(exists(full)).toBe(false);
  });

  it("the original's own errors pass through unchanged (ENOENT, EISDIR on a real directory)", () => {
    const repaired = repairRmSync(fs.rmSync);
    expect(codeOf(() => repaired(join(dir, 'нет')))).toBe('ENOENT');
    expect(() => repaired(join(dir, 'нет'), { force: true })).not.toThrow();
    const full = tree(join(dir, 'каталог'));
    expect(codeOf(() => repaired(full))).toBe('ERR_FS_EISDIR');
    expect(existsSync(join(full, 'верх.txt'))).toBe(true);
  });

  it('EISDIR on a link to a directory (#61020) → the link is removed, the target kept', () => {
    const target = tree(join(dir, 'цель'));
    const link = join(dir, 'ссылка');
    symlinkSync(target, link, LINK_TYPE);
    const eisdir: RmSyncFn = (path) => {
      throw Object.assign(new Error(`Path is a directory: ${String(path)}`), {
        code: 'ERR_FS_EISDIR',
      });
    };
    repairRmSync(eisdir)(link);
    expect(exists(link)).toBe(false);
    expect(existsSync(join(target, 'верх.txt'))).toBe(true);
  });

  it('a path the original removed and another process recreated in the gap is left alone (file, directory)', () => {
    // Чужой процесс между удалением и проверкой: исходный вызов снял запись, тут же появилась
    // новая под тем же именем (pid-файл, каталог). Это уже не то, что просили удалить.
    const pid = join(dir, 'server.pid');
    writeFileSync(pid, 'A');
    const recreateFile: RmSyncFn = (path) => {
      fs.unlinkSync(path);
      writeFileSync(path, 'B');
    };
    repairRmSync(recreateFile)(pid);
    expect(fs.readFileSync(pid, 'utf8')).toBe('B');

    const busy = tree(join(dir, 'пересоздан'));
    const recreateDir: RmSyncFn = (path) => {
      removePath(path, { recursive: true });
      mkdirSync(path);
      writeFileSync(join(String(path), 'новый.txt'), 'B');
    };
    repairRmSync(recreateDir)(busy, { recursive: true, force: true });
    expect(existsSync(join(busy, 'новый.txt'))).toBe(true);

    // Файл заменён каталогом: успешный вызов без `recursive` не превращается в ERR_FS_EISDIR.
    const swapped = join(dir, 'стал-каталогом');
    writeFileSync(swapped, 'A');
    const toDir: RmSyncFn = (path) => {
      fs.unlinkSync(path);
      mkdirSync(path);
    };
    expect(codeOf(() => repairRmSync(toDir)(swapped))).toBeUndefined();
    expect(lstatSync(swapped).isDirectory()).toBe(true);

    // EISDIR, а под тем же именем уже другая ссылка: ошибка исходного вызова остаётся, новую
    // ссылку обёртка не снимает.
    const target = tree(join(dir, 'цель-гонки'));
    const link = join(dir, 'ссылка-гонки');
    symlinkSync(target, link, LINK_TYPE);
    const relinked: RmSyncFn = (path) => {
      fs.unlinkSync(path);
      symlinkSync(target, String(path), LINK_TYPE);
      throw Object.assign(new Error('Path is a directory'), { code: 'ERR_FS_EISDIR' });
    };
    expect(codeOf(() => repairRmSync(relinked)(link))).toBe('ERR_FS_EISDIR');
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
  });

  it('the wrapper carries its original and never wraps itself twice', () => {
    const repaired = repairRmSync(silentNoop);
    expect((repaired as unknown as Record<symbol, unknown>)[REPAIRED]).toBe(silentNoop);
    expect(repairRmSync(repaired)).toBe(repaired);
  });
});

describe('probeRmSync and applyRmSyncRepair — the decision', () => {
  const probeTmp = (): string => {
    const tmp = join(dir, 'temp');
    mkdirSync(tmp);
    return tmp;
  };

  it('a silent original → broken (non-ascii + dir-link); probe dirs are cleaned up', () => {
    const tmp = probeTmp();
    const probe = probeRmSync({ rmSync: silentNoop, tmp });
    expect(probe).toMatchObject({ state: 'broken', node: process.version });
    expect(probe.faults).toEqual(['non-ascii', 'dir-link']);
    expect(readdirSync(tmp).filter((name) => name.startsWith(PROBE_PREFIX))).toEqual([]);
  });

  it('a correct remover → healthy, no faults; only a link that throws EISDIR → dir-link alone', () => {
    const tmp = probeTmp();
    expect(probeRmSync({ rmSync: removePath, tmp })).toMatchObject({
      state: 'healthy',
      faults: [],
    });
    const linkRefused: RmSyncFn = (path, options) => {
      if (lstatSync(path).isSymbolicLink()) {
        throw Object.assign(new Error('EISDIR'), { code: 'ERR_FS_EISDIR' });
      }
      removePath(path, options);
    };
    expect(probeRmSync({ rmSync: linkRefused, tmp }).faults).toEqual(['dir-link']);
    expect(readdirSync(tmp)).toEqual([]);
  });

  it('a remover that empties the link target (and then removes the link) → dir-link', () => {
    const descends: RmSyncFn = (path) => {
      if (!lstatSync(path).isSymbolicLink()) return removePath(path, { recursive: true });
      for (const name of readdirSync(path)) removePath(join(String(path), name));
      removePath(path);
    };
    expect(probeRmSync({ rmSync: descends, tmp: probeTmp() }).faults).toEqual(['dir-link']);
  });

  it('only the plain-call file left, or only the recursive tree left → non-ascii either way', () => {
    const leavesPlainCalls: RmSyncFn = (path, options) => {
      if (options) removePath(path, options);
    };
    const leavesTrees: RmSyncFn = (path, options) => {
      if (!options?.recursive) removePath(path, options);
    };
    expect(probeRmSync({ rmSync: leavesPlainCalls, tmp: probeTmp() }).faults).toEqual([
      'non-ascii',
      'dir-link',
    ]);
    // Ссылку снимает вызов без ключей, поэтому здесь остаётся только дерево.
    expect(probeRmSync({ rmSync: leavesTrees, tmp: join(dir, 'temp') }).faults).toEqual([
      'non-ascii',
    ]);
  });

  it('temp unusable → unknown with the reason, never broken', () => {
    const probe = probeRmSync({ rmSync: silentNoop, tmp: join(dir, 'нет-temp') });
    expect(probe.state).toBe('unknown');
    expect(probe.reason).toMatch(/ENOENT/);
  });

  it('healthy → target untouched, no export sync; broken → wrapped once, exports synced once', () => {
    let syncs = 0;
    const sync = (): void => {
      syncs += 1;
    };
    const healthyTarget = { rmSync: silentNoop };
    const healthy = applyRmSyncRepair(
      healthyTarget,
      { state: 'healthy', node: 'v0', faults: [] },
      sync,
    );
    expect(healthy).toMatchObject({ state: 'healthy', patched: false });
    expect(healthyTarget.rmSync).toBe(silentNoop);
    expect(syncs).toBe(0);

    const unknownTarget = { rmSync: silentNoop };
    const unknown = applyRmSyncRepair(
      unknownTarget,
      { state: 'unknown', node: 'v0', faults: [], reason: 'x' },
      sync,
    );
    expect(unknown.patched).toBe(false);
    expect(unknownTarget.rmSync).toBe(silentNoop);

    const brokenTarget = { rmSync: silentNoop };
    const broken = applyRmSyncRepair(
      brokenTarget,
      { state: 'broken', node: 'v0', faults: ['non-ascii'] },
      sync,
    );
    expect(broken).toMatchObject({ state: 'broken', patched: true, faults: ['non-ascii'] });
    expect(brokenTarget.rmSync).not.toBe(silentNoop);
    expect(syncs).toBe(1);
    expect(Object.isFrozen(broken)).toBe(true);

    const file = join(dir, 'через-цель.txt');
    writeFileSync(file, 'x');
    brokenTarget.rmSync(file);
    expect(exists(file)).toBe(false);
  });
});
