/**
 * Снятие стенда не оставляет за собой ни одного своего процесса (s13): сирота стенда — процесс, чей
 * родитель вышел, со скриптом и рабочим каталогом внутри каталога стенда, — снимается, каталог
 * удаляется без EBUSY, а своё ядро стенда останавливается само (файл остановки), а не жёстко.
 * Настоящий стенд (панель + ядро), настоящие процессы; подмен нет.
 *
 *   node --test tools/qa/throwaway-stand-orphans.test.mjs
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { startStand } from './throwaway-stand.mjs';

const spawned = new Set();
after(() => {
  for (const pid of spawned) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // Уже вышел.
    }
  }
});
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));

const LAUNCH =
  "const { spawn } = require('node:child_process');" +
  "spawn(process.execPath, [process.argv[1]], { detached: true, stdio: 'ignore', windowsHide: true, cwd: require('node:path').dirname(process.argv[1]) }).unref();";

describe(
  'throwaway stand: stop() leaves no process of the stand behind',
  { timeout: 300_000 },
  () => {
    it('an orphan inside the stand dir is killed, the dir is removed, the core stops itself', async () => {
      const stand = await startStand({ web: false, core: true, label: 'orphan-reap' });
      const root = stand.root;
      const work = join(root, 'orphan-work');
      mkdirSync(work);
      const pidFile = join(root, 'orphan.pid');
      writeFileSync(
        join(work, 'orphan.mjs'),
        `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(pidFile)}, String(process.pid));\nsetInterval(() => {}, 1000);\n`,
      );
      const run = spawnSync(process.execPath, ['-e', LAUNCH, join(work, 'orphan.mjs')], {
        windowsHide: true,
      });
      assert.equal(run.status, 0);
      let orphan = 0;
      for (let i = 0; i < 100 && !orphan; i += 1) {
        try {
          orphan = Number(readFileSync(pidFile, 'utf8').trim());
        } catch {
          await sleepMs(100);
        }
      }
      assert.ok(orphan > 0, 'orphan did not start');
      spawned.add(orphan);
      assert.ok(alive(orphan));

      const result = await stand.stop();

      for (let i = 0; i < 30 && alive(orphan); i += 1) await sleepMs(100);
      assert.equal(alive(orphan), false, 'orphan of the stand survived stop()');
      assert.equal(result.removeError, undefined, `dir not removed: ${result.removeError}`);
      assert.equal(existsSync(root), false, 'stand dir still exists');
      assert.deepEqual(result.left, []);
      // Ядро ушло само: чистая остановка, а не TerminateProcess.
      assert.match(stand.coreLog(), /stop-file, stopping/);
      assert.match(stand.coreLog(), /ядро вышло: код 0/);
      rmSync(root, { recursive: true, force: true });
    });
  },
);
