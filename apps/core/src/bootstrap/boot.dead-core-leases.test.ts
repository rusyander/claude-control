import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createTaskRegistry } from '../conductor/tasks.ts';
import { CREATED, deps, identity, tempDir } from '../journal/__fixtures__/journal-harness.ts';
import { TASK_FILES } from '../journal/journal.types.ts';
import { exitedPid } from '../platform/__fixtures__/exited-pid.ts';
import { ensureCoreHome } from '../platform/core-home.ts';
import { bootCore } from './boot.ts';

/**
 * Загрузка после краха ядра: аренды всех незаконченных задач держит прежнее, мёртвое ядро. Каждую
 * аренду ядро перехватывает, спросив ОС, жив ли держатель, — и раньше платило за каждую задачу
 * своим чтением таблицы процессов (на Windows — запуск PowerShell, ~1 с; 13 задач — 15 с загрузки,
 * под нагрузкой ~47 с). Задач здесь шесть: доказательству хватает, а посев каждой под нагрузкой стоит
 * секунды. Смерть одной личности, доказанная раз, окончательна: чтений на всю
 * загрузку меньше, чем задач. Таблица процессов настоящая, подсчитаны только её чтения.
 */

const reads = vi.hoisted(() => ({ count: 0 }));
vi.mock('../platform/process-table.ts', async (importOriginal) => {
  const real = await importOriginal<typeof import('../platform/process-table.ts')>();
  return {
    ...real,
    osProcessTable: () => {
      const table = real.osProcessTable();
      return {
        ...table,
        read: () => {
          reads.count += 1;
          return table.read();
        },
      };
    },
  };
});

const TASKS = 6;
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

describe('boot after a crash: leases held by the dead previous core', () => {
  it(`${TASKS} tasks whose leases the dead core left are all opened, with fewer process-table reads than tasks`, async () => {
    const root = tempDir('boot-dead-leases-');
    roots.push(root);
    const home = join(root, 'core');
    const layout = ensureCoreHome(home);
    // Прежнее ядро: этот же хост, номер уже свободен.
    const dead = identity({ pid: await exitedPid(), pidStart: 'gone' });
    const seed = createTaskRegistry(layout.tasks, deps({ me: dead }));
    const owners = new Map<string, string>();
    for (let i = 0; i < TASKS; i += 1) {
      const task = await seed.create(CREATED);
      owners.set(
        task.taskId,
        readFileSync(join(layout.tasks, task.taskId, TASK_FILES.owner), 'utf8'),
      );
    }
    // Крах: журналы закрыты, но запись аренды осталась, как её оставил бы SIGKILL.
    seed.closeAll();
    for (const [taskId, owner] of owners) {
      writeFileSync(join(layout.tasks, taskId, TASK_FILES.owner), owner);
    }

    reads.count = 0;
    const core = await bootCore({ home, build: 'boot-test', loop: false });
    const during = reads.count;
    try {
      const opened = readFileSync(join(layout.logs, 'core.jsonl'), 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { event: string; opened?: number })
        .find((e) => e.event === 'tasks.opened');
      expect(opened).toMatchObject({ opened: TASKS });
      expect(during, `process-table reads during boot: ${during}`).toBeLessThan(TASKS);
    } finally {
      await core.stop();
    }
  }, 180_000);
});
