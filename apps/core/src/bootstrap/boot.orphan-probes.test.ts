import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { createTaskRegistry } from '../conductor/tasks.ts';
import { CREATED, deps, tempDir } from '../journal/__fixtures__/journal-harness.ts';
import { newId } from '../lib/ids/uuidv7.ts';
import { exitedPid } from '../platform/__fixtures__/exited-pid.ts';
import { ensureCoreHome } from '../platform/core-home.ts';
import { type Liveness, livenessIn } from '../platform/process-identity.ts';
import { osProcessTable } from '../platform/process-table.ts';
import { stopTree } from '../platform/tree-stop.ts';
import { launchSession } from '../session-host/launch.ts';
import type { HostRecord, Identity } from '../session-host/protocol.ts';
import { bootCore } from './boot.ts';
import { BASE_PROBE_DIR } from './economy-wiring/base-start.ts';

/**
 * Проба базы, пережившая крах прежнего ядра (G9), снимается НАСТОЯЩЕЙ загрузкой: в каталогах
 * задач стоят настоящие хосты сеанса (`launchSession`, отрыв от ядра) с поддельным CLI — как
 * их оставил бы убитый SIGKILL процесс ядра. Одна задача закончена (её не открывают), другая не
 * открывается (журнал не читается): обе держат копию так же, как открытая. Старая запись хоста
 * с мёртвым номером не идёт под остановку и не попадает в журнал ядра.
 */

const CLI = fileURLToPath(
  new URL('../session-host/__fixtures__/numbered-cli.mjs', import.meta.url),
);

interface LogEvent {
  event: string;
  [key: string]: unknown;
}

function events(logs: string): LogEvent[] {
  return readFileSync(join(logs, 'core.jsonl'), 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as LogEvent);
}

function cliEnv(): Record<string, string> {
  return {
    ...Object.fromEntries(
      Object.entries(process.env).filter((e): e is [string, string] => e[1] !== undefined),
    ),
    COUNT: '100000',
    PACE_MS: '200',
  };
}

/**
 * Живость каждой личности по ОДНОМУ свежему снимку таблицы процессов. Каждое чтение на Windows —
 * отдельный запуск PowerShell (0,5 с в тишине, в разы дольше под нагрузкой), и чтение на каждую
 * личность съедало предел теста; снимок после загрузки ядра доказывает то же самое.
 */
async function livenessOf(ids: readonly Identity[]): Promise<Liveness[] | null> {
  const table = await osProcessTable().read();
  return 'value' in table ? ids.map((id) => livenessIn(table.value, id)) : null;
}

const leftovers: Identity[] = [];
const roots: string[] = [];
afterEach(async () => {
  // Красный прогон не оставляет хосты и CLI жить: снимаются по личности, как в тестах хоста.
  // Уже ушедших не останавливают — остановка мёртвого стоит своих чтений таблицы; снимок не
  // прочитался — останавливаются все.
  const ids = leftovers.splice(0);
  const states = await livenessOf(ids);
  for (const [i, id] of ids.entries()) {
    if (states?.[i] === 'dead') continue;
    await stopTree(id, { graceMs: 500 }).catch(() => undefined);
  }
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

/** Номер процесса, который уже вышел: запись хоста с ним — старая. */

/** Хост пробы, оставленный «убитым ядром» в каталоге сеанса задачи. */
async function orphanHost(tasksDir: string, taskId: string, sid: string) {
  const dir = join(tasksDir, taskId, 'sessions', sid, BASE_PROBE_DIR);
  const launched = await launchSession({
    dir,
    sessionId: `orphan-${sid}-${Date.now()}`,
    command: process.execPath,
    args: [CLI],
    cwd: dir,
    env: cliEnv(),
  });
  if (!launched.ok) throw new Error(launched.reason);
  leftovers.push(launched.host, launched.child);
  return launched;
}

describe('boot stops base probes orphaned by a crashed core', () => {
  it('a live probe host in a finished task and in a task that failed to reopen is stopped as a tree at boot and noted; a stale record with a dead host pid is not touched', async () => {
    const root = tempDir('boot-orphans-');
    roots.push(root);
    const home = join(root, 'core');
    const layout = ensureCoreHome(home);
    const seed = createTaskRegistry(layout.tasks, deps());
    const finished = await seed.create(CREATED);
    finished.append({ kind: 'task.ended', actor: 'core', data: { outcome: 'cancelled' } });
    finished.append({
      kind: 'report.final',
      actor: 'core',
      data: { at: 'ended', report: { sha256: 'a'.repeat(64), bytes: 1 } },
    });
    seed.closeAll();
    // Задача с нечитаемым журналом: загрузка её не открывает (refused), копия и проба остаются.
    const broken = newId();
    mkdirSync(join(layout.tasks, broken), { recursive: true });
    writeFileSync(join(layout.tasks, broken, 'journal.jsonl'), 'not a journal line\n');

    // Хосты запускаются разом: каждый запуск с отрывом — свой PowerShell и WMI, 3–15 с.
    const [a, b] = await Promise.all([
      orphanHost(layout.tasks, finished.taskId, 's-finished'),
      orphanHost(layout.tasks, broken, 's-broken'),
    ]);
    // Старая запись: хост ушёл, не записав исхода. Номер свободен — ни остановки, ни строки.
    const staleDir = join(layout.tasks, finished.taskId, 'sessions', 's-stale', BASE_PROBE_DIR);
    mkdirSync(staleDir, { recursive: true });
    const stale: HostRecord = {
      v: 1,
      host: { pid: await exitedPid(), start: 'gone' },
      child: null,
      channel: 'gone',
      startedAt: 0,
    };
    writeFileSync(join(staleDir, 'host.json'), JSON.stringify(stale));

    const core = await bootCore({ home, build: 'boot-test', loop: false });
    try {
      const log = events(layout.logs);
      expect(log.find((e) => e.event === 'tasks.opened')).toMatchObject({
        opened: 0,
        refused: [expect.objectContaining({ taskId: broken })],
      });
      const orphans = log.filter((e) => e.event === 'context.base.orphans');
      expect(orphans).toHaveLength(1);
      const outcomes = (orphans[0] as unknown as { outcomes: Array<Record<string, unknown>> })
        .outcomes;
      expect(outcomes.map((o) => o.sessionId).sort()).toEqual(['s-broken', 's-finished']);
      for (const o of outcomes) expect(o).toMatchObject({ how: 'tree', residual: 0 });
      // Сняты по-настоящему: и хосты, и их CLI (дерево), по свежему снимку таблицы процессов.
      const ids = [a.host, a.child, b.host, b.child];
      expect(await livenessOf(ids), ids.map((id) => id.pid).join(' ')).toEqual(
        ids.map(() => 'dead'),
      );
    } finally {
      await core.stop();
    }
  });
});
