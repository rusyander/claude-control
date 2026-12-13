import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { ModelCheckReply } from '../../conductor/checks/index.ts';
import { bindingOf } from '../../conductor/model-tools/binding.ts';
import { seedSession } from '../../conductor/model-tools/__fixtures__/seed.ts';
import { CREATED, openFresh } from '../../journal/__fixtures__/journal-harness.ts';
import { ensureCoreHome } from '../../platform/core-home.ts';
import { queueWiring } from './queue.ts';

/**
 * Остановка ядра снимает идущие проверки вместе с деревом (стенд s13: машина уснула посреди
 * `pnpm -r test`, прогон стенда вышел по сроку, а процессы, рождённые тестами репозитория, — сервер
 * `cc-runner-*` и его потомок — пережили и корень проверки, и ядро и держали каталог прогона: EBUSY
 * при удалении стенда). Проверка здесь — настоящий node-процесс под настоящей арендой очереди; её
 * команда рождает отвязанного потомка и выходит, оставляя сироту (родителя нет, обход дерева его
 * не видит) с рабочим каталогом внутри каталога прогона. Видна сироте только метка аренды в
 * окружении — по ней `stopTree` её и снимает. Подмены: только диск и git репозитория проверки.
 *
 * @covers bootstrap/verifier-wiring/queue.ts
 */

const roots: string[] = [];
const spawned: number[] = [];
afterAll(() => {
  // Страховка теста: что бы ни случилось, процессы теста не переживают его.
  for (const pid of spawned) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // Уже вышел.
    }
  }
  for (const r of roots)
    rmSync(r, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
});

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const until = async <T>(probe: () => T | undefined, label: string, ms = 90_000): Promise<T> => {
  const deadline = Date.now() + ms;
  for (;;) {
    const got = probe();
    if (got !== undefined) return got;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 100));
  }
};

const pidIn = (file: string): number | undefined => {
  try {
    const n = Number(readFileSync(file, 'utf8').trim());
    return Number.isInteger(n) && n > 0 ? n : undefined;
  } catch {
    return undefined;
  }
};

/** Сирота: живёт, пока жив, рабочий каталог — под каталогом прогона (как тест репозитория, не убравший сервер). */
const ORPHAN = [
  "import { mkdirSync, writeFileSync } from 'node:fs';",
  "import { join } from 'node:path';",
  "const held = join(process.env.TEMP ?? '.', 'held');",
  'mkdirSync(held, { recursive: true });',
  'process.chdir(held);',
  'writeFileSync(process.argv[2], String(process.pid));',
  'setInterval(() => {}, 1000);',
  '',
].join('\n');

/** Родитель сироты: рождает её отвязанной (своё окружение — с меткой аренды) и сразу выходит. */
const LAUNCHER = [
  "import { spawn } from 'node:child_process';",
  "const orphan = spawn(process.execPath, [process.argv[2], process.argv[3]], { detached: true, stdio: 'ignore', windowsHide: true });",
  'orphan.unref();',
  '',
].join('\n');

/** Проверка: пишет свой номер, рождает сироту через промежуточный процесс и висит. */
const HOLD = [
  "import { spawnSync } from 'node:child_process';",
  "import { writeFileSync } from 'node:fs';",
  'writeFileSync(process.argv[2], String(process.pid));',
  'spawnSync(process.execPath, [process.argv[3], process.argv[4], process.argv[5]], { stdio: "ignore" });',
  'setInterval(() => {}, 1000);',
  '',
].join('\n');

async function stand() {
  const root = mkdtempSync(join(tmpdir(), 'adk-qstop-'));
  roots.push(root);
  const home = ensureCoreHome(join(root, 'home'));
  const repo = join(root, 'repo');
  const holdPid = join(root, 'hold.pid');
  const orphanPid = join(root, 'orphan.pid');
  mkdirSync(join(repo, '.agentdeck'), { recursive: true });
  writeFileSync(join(repo, 'hold.mjs'), HOLD);
  writeFileSync(join(repo, 'launcher.mjs'), LAUNCHER);
  writeFileSync(join(repo, 'orphan.mjs'), ORPHAN);
  writeFileSync(
    join(repo, '.agentdeck/checks.json'),
    `${JSON.stringify({
      v: 1,
      checks: [
        {
          id: 'hold',
          class: 'static',
          argv: ['node', 'hold.mjs', holdPid, 'launcher.mjs', 'orphan.mjs', orphanPid],
          requiredAt: ['publish'],
        },
      ],
    })}\n`,
  );
  execFileSync('git', ['init', '-q', '-b', 'main', repo], { stdio: 'ignore' });
  execFileSync('git', ['-C', repo, 'add', '-A'], { stdio: 'ignore' });
  execFileSync(
    'git',
    ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'base'],
    { stdio: 'ignore' },
  );
  const { task } = await openFresh(join(root, 'tasks'));
  task.append({
    kind: 'task.created',
    actor: 'core',
    data: { ...CREATED, repos: [{ repoKey: 'r1', path: repo, baseRef: 'main' }] },
  });
  const seeded = seedSession(task, { stepKind: 'work' });
  const bound = bindingOf(task, seeded.sessionId);
  if (!('binding' in bound)) throw new Error(bound.reason);
  return { home, task, b: bound.binding, holdPid, orphanPid };
}

describe('queueWiring.stop: идущая проверка снимается вместе с деревом и сиротами метки аренды', () => {
  it('сирота проверки (родитель вышел) и сама проверка не переживают остановку, каталог прогона убран, проверка не красная', async () => {
    const s = await stand();
    const w = queueWiring({ registry: { live: () => s.task }, layout: s.home });
    const answer = w.check(s.task, s.b, { checkId: 'hold' }) as Promise<ModelCheckReply>;
    answer.catch(() => undefined);

    const hold = await until(() => pidIn(s.holdPid), 'the check process to start');
    const orphan = await until(() => pidIn(s.orphanPid), 'the orphan to start');
    spawned.push(hold, orphan);
    expect(alive(hold)).toBe(true);
    expect(alive(orphan)).toBe(true);
    const parts = await w.parts();
    if (!('value' in parts)) throw new Error('verifier not ready');
    const runsDir = parts.value.deps.tempRoot;
    expect(readdirSync(runsDir)).toHaveLength(1);

    await w.stop();

    expect(alive(orphan), 'orphan of the check tree survived the core stop').toBe(false);
    expect(alive(hold), 'the check process survived the core stop').toBe(false);
    // Каталог прогона (рабочий каталог сироты внутри него) убран — нечему держать стенд.
    expect(existsSync(runsDir) ? readdirSync(runsDir) : []).toEqual([]);
    const reply = await answer;
    expect(reply.verdict, JSON.stringify(reply)).not.toBe('pass');
    expect(reply.verdict).not.toBe('fail');
    s.task.close();
  }, 180_000);

  it('после остановки новый прогон не начинается', async () => {
    const s = await stand();
    const w = queueWiring({ registry: { live: () => s.task }, layout: s.home });
    await w.stop();
    const reply = (await w.check(s.task, s.b, { checkId: 'hold' })) as ModelCheckReply;
    expect(reply.verdict).not.toBe('pass');
    expect(pidIn(s.holdPid)).toBeUndefined();
    s.task.close();
  }, 120_000);
});
