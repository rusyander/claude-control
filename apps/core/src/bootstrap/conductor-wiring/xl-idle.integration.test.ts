import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { createTaskRegistry } from '../../conductor/tasks.ts';
import { seedSession } from '../../conductor/model-tools/__fixtures__/seed.ts';
import { CREATED, deps } from '../../journal/__fixtures__/journal-harness.ts';
import { expectNoLeaks } from '../../routes/__fixtures__/no-leaks.ts';
import { liveRunnerFiles } from '../../routes/local/own/__fixtures__/fake-gpu.ts';
import { stopLeaseServers } from '../../routes/local/own/__fixtures__/lease-sweep.ts';
import { ownDir, ownOptions } from '../../routes/local/own/__fixtures__/own-options.ts';
import { createOwnRoute } from '../../routes/local/own/own.ts';
import { createSlotQueue } from '../../routes/local/own/slot.ts';
import { createRouteRegistry } from '../../routes/registry.ts';
import { journalLease } from '../session-road/lease-release.ts';
import { journalRecorder } from '../session-road/recorder.ts';
import { createSessionRoad, type RoadDeps } from '../session-road/road.ts';
import type { SessionRoad } from '../session-road.ts';
import type { ConductorWiringDeps } from './conductor-wiring.types.ts';
import { xlPortFor } from './split.ts';
import { xlIdleRelease } from './xl-idle.ts';

/**
 * Родитель XL ушёл ждать детей (прогон P11 15.11, ts-s-01): аренда своей модели, взятая его
 * сеансом под `task-end`, отпускается дорогой сессии сейчас, и сын, ждавший слот, его получает.
 * Настоящие: маршрут `local:own` над подставным маршрутизатором с раннером, очередь слотов,
 * журналы задач, книга аренд дороги и протокол снятия маршрута. Дороге даны только поля, которые
 * читает снятие аренд.
 */

const root = mkdtempSync(join(tmpdir(), 'xl-idle-'));
const layout = ownDir(join(root, 'own'));
afterAll(async () => {
  await stopLeaseServers(root);
  for (const r of await liveRunnerFiles(layout.vramDir)) process.kill(r.pid);
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}, 120_000);

describe('XL parent waiting for children releases its own-model lease (P11 ts-s-01)', () => {
  it('the child blocked on the slot gets it after idle; every parent rid verified; a repeat releases nothing', async () => {
    const registry = createTaskRegistry(join(root, 'tasks'), deps());
    const parent = await registry.create(CREATED);
    const child = await registry.create(CREATED);
    const slots = createSlotQueue();
    const route = createOwnRoute({ ...ownOptions(layout), slots });
    const road = createSessionRoad({
      layout: { root: join(root, 'home'), token: join(root, 'home', 'token') },
      routes: createRouteRegistry([route]),
    } as unknown as RoadDeps);

    // Сеанс родителя взял аренду так, как берёт дорога: ресурсы в журнал, строка `route-lease`.
    const { sessionId } = seedSession(parent, { stepKind: 'plan' });
    const lease = await route.acquire(
      { taskId: parent.taskId, sessionId, model: 'tiny-model' },
      journalRecorder(parent),
    );
    journalLease(parent, sessionId, { routeId: route.id, lease });
    const rids = lease.resources.map((r) => r.rid);
    expect(rids.length).toBeGreaterThan(1);

    // Сын ждёт слот — то, на чём стоял прогон: держатель живёт до конца родителя.
    let childLease: Awaited<ReturnType<typeof route.acquire>> | undefined;
    const pending = route
      .acquire({ taskId: child.taskId, model: 'tiny-model' }, journalRecorder(child))
      .then((got) => (childLease = got));
    await new Promise((done) => setTimeout(done, 500));
    expect(childLease).toBeUndefined();
    expect(slots.waiting('gpu')).toBe(1);

    const notes: { event: string; data: Record<string, unknown> }[] = [];
    const idle = xlIdleRelease(road, (event, data) => notes.push({ event, data }));
    await idle(parent);

    for (const rid of rids) expect(parent.state.resources[rid]?.status).toBe('verified');
    expect(notes).toEqual([]);
    await pending;
    expect(childLease?.resources.some((r) => r.kind === 'model-slot')).toBe(true);

    // Круг ожидания зовёт снова — второго снятия нет; конец задачи снятое пропускает.
    await idle(parent);
    const atEnd = await road.releaseLeases(parent);
    expect(atEnd.verified).toEqual([]);
    expectNoLeaks(atEnd.leaks);

    expectNoLeaks((await route.release(childLease!, journalRecorder(child))).leaks);
    expect(slots.held('gpu')).toBe(false);
    registry.closeAll();
  }, 120_000);
});

describe('the conductor XL port carries idle through the session road', () => {
  it('xlPortFor(deps).idle releases through deps.road once per task; a road failure is a named note, not a throw', async () => {
    const registry = createTaskRegistry(join(root, 'tasks-port'), deps());
    const parent = await registry.create(CREATED);
    const calls: string[] = [];
    let fail = false;
    const road = {
      releaseLeases: async (task) => {
        calls.push(task.taskId);
        if (fail) throw new Error('route gone');
        return { verified: [], leaks: [{ rid: 'r1', reason: 'vram not back' }], unread: [] };
      },
    } as Pick<SessionRoad, 'releaseLeases'> as SessionRoad;
    const notes: { event: string; data: Record<string, unknown> }[] = [];
    const port = xlPortFor({
      registry,
      road,
      note: (event: string, data: Record<string, unknown>) => notes.push({ event, data }),
      layout: { scenarios: join(root, 'scenarios') },
    } as unknown as ConductorWiringDeps);
    await port.idle!(parent);
    await port.idle!(parent);
    expect(calls).toEqual([parent.taskId]);
    expect(notes).toEqual([
      {
        event: 'xl.parent-lease-leaks',
        data: { taskId: parent.taskId, leaks: [{ rid: 'r1', reason: 'vram not back' }] },
      },
    ]);

    const other = await registry.create(CREATED);
    fail = true;
    await port.idle!(other);
    expect(notes.at(-1)).toEqual({
      event: 'xl.parent-lease-failed',
      data: { taskId: other.taskId, reason: 'Error: route gone' },
    });
    registry.closeAll();
  });
});
