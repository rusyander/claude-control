import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { journalRecorder } from '../bootstrap/session-road/recorder.ts';
import { CREATED, deps as journalDeps } from '../journal/__fixtures__/journal-harness.ts';
import { createTask } from '../journal/resume.ts';
import { ensureHopHost } from '../routes/hops/hops.ts';
import { createStubRoute, parseStubServerRef } from '../routes/stub/stub.ts';
import { launchSession } from '../session-host/launch.ts';
import { sweepStaleLive } from '../../vitest.temp-sandbox.ts';
import { coreIdentitiesUnder, reapCoreProcessesUnder } from './__fixtures__/reap-home.ts';
import { currentOs, hasValue } from './os-kind.ts';
import { createLivenessProbe, identityOfPid } from './process-identity.ts';
import { osProcessTable, type ProcessIdentity } from './process-table.ts';
import { stopTree } from './tree-stop.ts';

/**
 * Снятие отвязанных процессов ядра по дому (этап 10, зона C, проход 6) — настоящие хосты: хост
 * звеньев (`ensureHopHost`, как его поднимает ядро) и хост сессии (`launchSession`) с «CLI» —
 * спящим node. Хосты отвязаны и переживают своего родителя (P10, P123), поэтому тест и прогон
 * снимают их сами; до прохода 6 они жили днями под `vc-*` и `agentdeck-live\vl-*`.
 * Снятие — только по записям под своим каталогом: хост чужого дома остаётся жить.
 */

const root = mkdtempSync(join(tmpdir(), 'reap-home-'));
const probe = createLivenessProbe(undefined, 0);
const leftovers: ProcessIdentity[] = [];

afterAll(async () => {
  // Свои процессы теста, которые проверка нарочно оставила (чужой дом, неразмеченный каталог).
  await Promise.all(leftovers.map((id) => stopTree(id, { graceMs: 500 }).catch(() => undefined)));
});

const alive = async (id: ProcessIdentity): Promise<boolean> =>
  (await probe.isAlive(id, { fresh: true })) === 'alive';

async function sessionHost(home: string, name: string) {
  const dir = join(home, 'tasks', name, 'sessions', 's1');
  const launched = await launchSession({
    dir,
    sessionId: `reap-${name}-${Date.now()}`,
    command: process.execPath,
    args: ['-e', 'setInterval(() => {}, 1e6)'],
    cwd: home,
    env: {},
  });
  if (!launched.ok) throw new Error(launched.reason);
  return { host: launched.host, cli: launched.child };
}

/** Отвязанный спящий node, чья командная строка называет `path` — и никакой записи ядра. */
async function sleeper(path: string): Promise<ProcessIdentity> {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1e6)', path], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
  });
  child.unref();
  const identity = await identityOfPid(child.pid!);
  if (!hasValue(identity)) throw new Error(`sleeper ${child.pid}: no identity`);
  return identity.value;
}

async function hopHost(home: string): Promise<ProcessIdentity> {
  const handle = await ensureHopHost({ home, retryPauseMs: 10 });
  const identity = await identityOfPid(handle.pid);
  if (!hasValue(identity)) throw new Error(`hop host ${handle.pid}: no identity`);
  return identity.value;
}

describe('reap the detached core processes recorded under one home', () => {
  it('hop host + session host + its CLI under the home die; a host of another home lives', async () => {
    const home = join(root, 'own', '.agentdeck', 'core');
    const other = join(root, 'other');
    mkdirSync(home, { recursive: true });
    const hop = await hopHost(home);
    const session = await sessionHost(home, 't1');
    const foreign = await sessionHost(other, 't2');
    leftovers.push(foreign.host, foreign.cli);
    for (const id of [hop, session.host, session.cli, foreign.host])
      expect(await alive(id)).toBe(true);

    const roles = coreIdentitiesUnder(join(root, 'own'))
      .map((id) => id.role)
      .sort();
    expect(roles).toEqual(['cli', 'hop-host', 'host']);
    const report = await reapCoreProcessesUnder(join(root, 'own'));

    expect(report.residual).toEqual([]);
    for (const id of [hop, session.host, session.cli]) expect(await alive(id)).toBe(false);
    expect(await alive(foreign.host)).toBe(true);
    expect(await alive(foreign.cli)).toBe(true);
  }, 120_000);

  it('already dead recorded processes cost one process-table read in all, not a tree stop each', async () => {
    // Уборка набора шла 131 с после итога vitest (11.11): 170 записанных личностей, почти все
    // мертвы, и остановка дерева каждой заново читала таблицу процессов (~0,75 с на Windows).
    const home = join(root, 'dead', '.agentdeck', 'core');
    mkdirSync(home, { recursive: true });
    for (const name of ['d1', 'd2', 'd3']) {
      const session = await sessionHost(home, name);
      await stopTree(session.host, { graceMs: 500 });
      // Мёртв и хост: на Linux он может висеть зомби, а зомби уборка тоже не останавливает.
      expect(await alive(session.host)).toBe(false);
      expect(await alive(session.cli)).toBe(false);
    }
    expect(coreIdentitiesUnder(join(root, 'dead'))).toHaveLength(6);
    const table = osProcessTable(currentOs());
    let reads = 0;
    const report = await reapCoreProcessesUnder(join(root, 'dead'), {
      source: {
        read: () => {
          reads += 1;
          return table.read();
        },
      },
    });
    expect(report).toMatchObject({ residual: [] });
    expect(report.unknown).toBeUndefined();
    expect(reads).toBe(1);
  }, 120_000);

  it('stale-run sweep: a marked dead-owner dir gives up its hosts and goes; an unmarked one keeps them', async () => {
    const parent = join(root, 'live');
    const marked = join(parent, 'vl-marked');
    const unmarked = join(parent, 'vl-unmarked');
    for (const dir of [marked, unmarked]) {
      mkdirSync(dir, { recursive: true });
      // Владелец мёртв: номер вне диапазона живых процессов.
      writeFileSync(join(dir, 'owner.pid'), '2147483646');
    }
    writeFileSync(join(marked, 'reap-owned'), '');
    const own = await sessionHost(join(marked, 'stand'), 't3');
    const kept = await sessionHost(join(unmarked, 'stand'), 't4');
    leftovers.push(kept.host, kept.cli);

    const removed = await sweepStaleLive(parent, Date.now());

    expect(await alive(own.host)).toBe(false);
    expect(await alive(own.cli)).toBe(false);
    expect(removed).toContain('vl-marked');
    expect(existsSync(marked)).toBe(false);
    // Каталог прогона до прохода 6: его остатки — решение человека, процессы не трогаются.
    expect(await alive(kept.host)).toBe(true);
  }, 120_000);

  it('stale-run sweep: a process with no record left, naming the run dir in its command line, dies with the dir; one naming a longer sibling name lives', async () => {
    // 12.11: тест снёс свой стенд целиком вместе с host.json, а хост, не ушедший по остановке сессии
    // под нагрузкой, жил часами с настоящим CLI — уборка по записям его не видела.
    const parent = join(root, 'naming');
    const dir = join(parent, 'vl-Nm4Q7z');
    mkdirSync(join(dir, 'stand'), { recursive: true });
    writeFileSync(join(dir, 'owner.pid'), '2147483646');
    writeFileSync(join(dir, 'reap-owned'), '');
    const orphan = await sleeper(join(dir, 'stand', 'sessions', 's1'));
    const sibling = await sleeper(join(parent, 'vl-Nm4Q7zX', 'stand'));
    leftovers.push(sibling);
    expect(coreIdentitiesUnder(dir)).toEqual([]);

    const removed = await sweepStaleLive(parent, Date.now());

    expect(await alive(orphan)).toBe(false);
    expect(removed).toContain('vl-Nm4Q7z');
    expect(existsSync(dir)).toBe(false);
    expect(await alive(sibling)).toBe(true);
  }, 120_000);

  it('stub-route server recorded only by the task journal (resource.created) dies with its home', async () => {
    // Сервер заглушки маршрута (этап 11) переживает ядро (P10) и записан ТОЛЬКО строкой
    // `resource.created` журнала задачи — ни `procs.json`, ни `host.json`. До правки уборка его
    // не видела: прерванный прогон оставлял серверы жить (07.11: 1 в основном дереве, 10 в копии).
    const tasks = join(root, 'stub', '.agentdeck', 'core', 'tasks');
    mkdirSync(tasks, { recursive: true });
    const task = await createTask(tasks, CREATED, journalDeps());
    const route = createStubRoute({ name: 'reap', script: ['left'] });
    const lease = await route.acquire(
      { taskId: task.taskId, model: 'stub-model' },
      journalRecorder(task),
    );
    task.close();
    const ref = lease.resources.find((r) => r.kind === 'stub-server')?.ref ?? '';
    const parsed = parseStubServerRef(ref);
    if ('unreadable' in parsed) throw new Error(parsed.unreadable);
    const server = parsed.identity;
    leftovers.push(server);
    expect(await alive(server)).toBe(true);

    expect(
      coreIdentitiesUnder(join(root, 'stub')).map((id) => [id.role, id.pid, id.start]),
    ).toEqual([['server', server.pid, server.start]]);
    const report = await reapCoreProcessesUnder(join(root, 'stub'));

    expect(report.residual).toEqual([]);
    expect(await alive(server)).toBe(false);
  }, 60_000);
});
