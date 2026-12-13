/**
 * Крючок стенда `beforeRemove` — на настоящих стендах (панель + своё ядро, без фронта): зовётся,
 * когда ядро уже снято, а каталог ещё цел, на каждом пути удаления — `stop()`, неудачный подъём
 * (ядро упало на старте) и обработчик `exit` после SIGINT. Прогон доказательства уносит так журнал
 * ядра (`proofStandOptions`, proof/run-evidence.mjs).
 *
 *   node --test tools/qa/throwaway-stand-removal.test.mjs
 */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { startStand } from './throwaway-stand.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const scratch = [];
after(() => {
  for (const d of scratch) rmSync(d, { recursive: true, force: true });
});
function temp() {
  const d = mkdtempSync(join(tmpdir(), 'stand-removal-'));
  scratch.push(d);
  return d;
}
/** Жив ли процесс: сигнал 0 только проверяет, есть ли он. */
function alive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
/** Что крючок видит в момент вызова: дом ядра цел, его конфиг на месте, ядро мертво. */
function sight({ root, coreHome }, corePid) {
  return {
    root,
    coreHome,
    homeThere: Boolean(coreHome) && existsSync(coreHome),
    configThere: Boolean(coreHome) && existsSync(join(coreHome, 'config.json')),
    coreAlive: alive(corePid?.()),
  };
}

describe(
  'throwaway stand: beforeRemove runs after the core is gone and before the dir is removed, on every removal path',
  { timeout: 300_000 },
  () => {
    it('stop(): the hook runs once, sees the core home and its config with the core process dead; the dir is removed after it', async () => {
      const seen = [];
      let corePid;
      const stand = await startStand({
        web: false,
        core: true,
        label: 'hook-stop',
        beforeRemove: (at) => seen.push(sight(at, corePid)),
      });
      corePid = stand.corePid;
      try {
        assert.ok(alive(stand.corePid()), 'ядро стенда живо до stop()');
      } finally {
        await stand.stop();
      }
      await stand.stop();
      assert.equal(seen.length, 1, JSON.stringify(seen));
      const [s] = seen;
      assert.equal(s.coreHome, stand.coreHome);
      assert.deepEqual([s.homeThere, s.configThere, s.coreAlive], [true, true, false]);
      assert.equal(existsSync(s.root), false, 'каталог стенда удалён после крючка');
    });

    it('boot failure: the core crashes on start, startStand removes the stand itself and the hook still sees the core home; a throwing hook neither masks the boot error nor keeps the dir', async () => {
      const dir = temp();
      const boom = join(dir, 'boom.cjs').replaceAll('\\', '/');
      writeFileSync(boom, "throw new Error('core boot sabotaged');\n");
      const seen = [];
      // Стенд, вопреки ожиданию поднявшийся, снимается здесь: иначе его процессы держат тест вечно.
      let upAnyway;
      try {
        await assert.rejects(
          startStand({
            web: false,
            core: true,
            label: 'hook-boot',
            coreEnv: { NODE_OPTIONS: `--require "${boom}"` },
            beforeRemove: (at) => {
              seen.push(sight(at));
              throw new Error('hook broke');
            },
          }).then((stand) => (upAnyway = stand)),
          /ядро стенда (упало|не поднялось)/,
        );
      } finally {
        await upAnyway?.stop();
      }
      assert.equal(seen.length, 1, JSON.stringify(seen));
      assert.deepEqual([seen[0].homeThere, seen[0].configThere], [true, true]);
      assert.equal(existsSync(seen[0].root), false);
    });

    it('SIGINT: the exit handler of a stand process runs the hook (core dead, home there) before removing the dir; exit code 130', async () => {
      const dir = temp();
      const marker = join(dir, 'marker.json');
      const up = join(dir, 'up');
      const child = join(dir, 'child.mjs');
      // POSIX: настоящий SIGINT процессу (сигнал -> `onInt` -> `process.exit(130)` -> `exit`).
      // Windows: сигнал дочернему процессу не послать (`kill` там — TerminateProcess без обработчиков),
      // поэтому зовётся тот же обработчик стенда через `process.emit`.
      const realSignal = process.platform !== 'win32';
      writeFileSync(
        child,
        [
          "import { existsSync, writeFileSync } from 'node:fs';",
          "import { join } from 'node:path';",
          `import { startStand } from ${JSON.stringify(pathToFileURL(join(here, 'throwaway-stand.mjs')).href)};`,
          'let corePid = 0;',
          'const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };',
          'const stand = await startStand({',
          "  web: false, core: true, label: 'hook-sigint',",
          '  beforeRemove: ({ root, coreHome }) => writeFileSync(',
          `    ${JSON.stringify(marker)},`,
          '    JSON.stringify({ root, coreHome, homeThere: existsSync(coreHome),',
          "      configThere: existsSync(join(coreHome, 'config.json')), coreAlive: alive(corePid), corePid }),",
          '  ),',
          '});',
          'corePid = stand.corePid();',
          realSignal
            ? `writeFileSync(${JSON.stringify(up)}, 'up'); setInterval(() => {}, 1000);`
            : "process.emit('SIGINT', 'SIGINT');",
          // Обработчик не вывел процесс — стенд снимается сам, код 3 (тест красный, сирот нет).
          'setTimeout(() => stand.stop().then(() => process.exit(3)), 60_000);',
        ].join('\n'),
      );
      let r;
      if (realSignal) {
        const proc = spawn(process.execPath, [child], { stdio: ['ignore', 'pipe', 'pipe'] });
        let out = '';
        proc.stdout.on('data', (b) => (out += b));
        proc.stderr.on('data', (b) => (out += b));
        let exited = false;
        const closed = new Promise((done) =>
          proc.on('close', (status) => {
            exited = true;
            done(status);
          }),
        );
        const limit = Date.now() + 120_000;
        // Упавший при загрузке потомок не ждёт 120 с до утверждения: опрос следит за `closed`.
        while (!existsSync(up) && !exited && Date.now() < limit)
          await new Promise((t) => setTimeout(t, 200));
        if (!existsSync(up)) {
          // Не поднялся (или ещё поднимается): потомок снимается по своему дескриптору.
          if (!exited) proc.kill();
          assert.fail(`стенд не поднялся (выход: ${exited ? await closed : 'нет'}):\n${out}`);
        }
        proc.kill('SIGINT');
        r = { status: await closed, stdout: out, stderr: '' };
      } else {
        r = spawnSync(process.execPath, [child], { encoding: 'utf8', timeout: 240_000 });
      }
      assert.equal(r.status, 130, `${r.stdout}\n${r.stderr}`);
      assert.ok(existsSync(marker), `крючок не позван:\n${r.stdout}\n${r.stderr}`);
      const s = JSON.parse(readFileSync(marker, 'utf8'));
      assert.ok(s.corePid > 0);
      assert.deepEqual([s.homeThere, s.configThere, s.coreAlive], [true, true, false]);
      assert.equal(existsSync(s.root), false);
    });

    it('stop() whose removal fails: the hook has run once and does not run again when the process exits', () => {
      const dir = temp();
      const hooks = join(dir, 'hooks.log');
      const result = join(dir, 'result.json');
      const child = join(dir, 'child.mjs');
      writeFileSync(
        child,
        [
          "import { appendFileSync, chmodSync, existsSync, writeFileSync } from 'node:fs';",
          "import { spawn } from 'node:child_process';",
          "import { join } from 'node:path';",
          `import { startStand } from ${JSON.stringify(pathToFileURL(join(here, 'throwaway-stand.mjs')).href)};`,
          'const stand = await startStand({',
          "  web: false, core: true, label: 'hook-nodelete',",
          `  beforeRemove: () => appendFileSync(${JSON.stringify(hooks)}, 'x'),`,
          '});',
          "const home = join(stand.root, 'home');",
          // Удалению мешает занятый каталог: на Windows — чужой процесс с рабочим каталогом в нём,
          // на POSIX — каталог без права записи (от root это не мешает — тест тогда красный сам).
          'let holder;',
          "if (process.platform === 'win32') {",
          "  holder = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 120000)'], { cwd: home, stdio: 'ignore', windowsHide: true });",
          '} else {',
          '  chmodSync(home, 0o555);',
          '}',
          // Зарегистрирован после обработчика стенда: выполняется после его второй попытки удаления.
          "process.on('exit', () => { holder?.kill(); if (!holder) try { chmodSync(home, 0o755); } catch {} });",
          'const r = await stand.stop();',
          `writeFileSync(${JSON.stringify(result)}, JSON.stringify({ root: stand.root, removeError: r.removeError ?? null, left: r.left }));`,
          'process.exit(0);',
        ].join('\n'),
      );
      const r = spawnSync(process.execPath, [child], { encoding: 'utf8', timeout: 240_000 });
      assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
      const s = JSON.parse(readFileSync(result, 'utf8'));
      assert.ok(s.removeError, `удаление должно было не пройти:\n${r.stdout}`);
      assert.equal(readFileSync(hooks, 'utf8'), 'x', 'крючок вызван ровно один раз');
      // Хозяин ушёл, мешавший процесс снят: остаток каталога убирает тест.
      // Под нагрузкой (набор tools/ идёт в cores−1 потоков) мешавший процесс уходит не сразу.
      rmSync(s.root, { recursive: true, force: true, maxRetries: 40, retryDelay: 500 });
    });

    it('a foreign core home (`core: { home }`) is not handed to the hook: its journal is not this stand’s', async () => {
      const dir = temp();
      const foreign = join(dir, 'foreign-home');
      mkdirSync(foreign, { recursive: true });
      const boom = join(dir, 'boom.cjs').replaceAll('\\', '/');
      writeFileSync(boom, "throw new Error('core boot sabotaged');\n");
      const seen = [];
      let upAnyway;
      try {
        await assert.rejects(
          startStand({
            web: false,
            core: { home: foreign },
            label: 'hook-foreign',
            coreEnv: { NODE_OPTIONS: `--require "${boom}"` },
            beforeRemove: (at) => seen.push(at.coreHome),
          }).then((stand) => (upAnyway = stand)),
          /ядро стенда (упало|не поднялось)/,
        );
      } finally {
        await upAnyway?.stop();
      }
      assert.deepEqual(seen, ['']);
    });
  },
);
