import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { CORE_HOME_LOCK_FILE } from '@agentdeck/contracts/core/supervisor';
import { killProcessTree } from '../../lib/kill-tree.mjs';
import { launchCore } from './launch.ts';
import { readCoreLockPid } from './probe.ts';

/**
 * Замок дома ядра глазами надзора: по нему своё долго грузящееся ядро отличается от зависшего.
 * Формат замка пишет ядро (`apps/core/src/bootstrap/boot/home-lock.ts`), читает панель — поэтому
 * второй тест поднимает НАСТОЯЩЕЕ ядро той же дорогой, что надзор, и сверяет номер из замка с
 * номером запущенного процесса.
 */

const dirs: string[] = [];
const tempDir = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
};
afterAll(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function homeWithLock(text?: string): string {
  const dir = tempDir('core-lock-read-');
  if (text !== undefined) writeFileSync(join(dir, CORE_HOME_LOCK_FILE), text, 'utf8');
  return dir;
}

describe('readCoreLockPid: the pid in the core home lock', () => {
  it('a lock record → its pid', () => {
    expect(readCoreLockPid(homeWithLock('{"leaseId":"x","pid":4242,"pidStart":"1"}'))).toBe(4242);
  });

  it('no lock, broken JSON, no pid, a non-integer or non-positive pid → null', () => {
    expect(readCoreLockPid(homeWithLock())).toBeNull();
    expect(readCoreLockPid(homeWithLock('{ broken'))).toBeNull();
    expect(readCoreLockPid(homeWithLock('null'))).toBeNull();
    expect(readCoreLockPid(homeWithLock('{"leaseId":"x"}'))).toBeNull();
    expect(readCoreLockPid(homeWithLock('{"pid":"4242"}'))).toBeNull();
    expect(readCoreLockPid(homeWithLock('{"pid":0}'))).toBeNull();
    expect(readCoreLockPid(homeWithLock('{"pid":12.5}'))).toBeNull();
  });
});

describe('readCoreLockPid against a real core launched the supervisor’s way', () => {
  it('the real core takes the lock with its own pid early in boot', async () => {
    const home = join(tempDir('core-lock-real-'), 'core-home');
    const env = { ...process.env };
    delete env.VITEST;
    delete env.VITEST_WORKER_ID;
    const got = await launchCore({ home, env });
    try {
      const until = Date.now() + 30_000;
      let seen: number | null = null;
      while (seen === null && Date.now() < until) {
        seen = readCoreLockPid(home);
        if (seen === null) await new Promise((done) => setTimeout(done, 100));
      }
      expect(seen).toBe(got.pid);
    } finally {
      killProcessTree(got.pid);
      await new Promise((done) => setTimeout(done, 500));
    }
  }, 60_000);
});
