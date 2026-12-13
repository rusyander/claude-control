import { rmSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startStand, type Stand } from '../../api/__fixtures__/api-harness.ts';
import { seedSession } from '../../conductor/model-tools/__fixtures__/seed.ts';
import type { SeatAsk } from '../../conductor/schedule/index.ts';
import { tempDir } from '../../journal/__fixtures__/journal-harness.ts';
import type { LiveTask } from '../../journal/resume.ts';
import { newId } from '../../lib/ids/uuidv7.ts';
import type { RouteRegistry } from '../../routes/registry.ts';
import { journalLease } from '../session-road/lease-release.ts';
import { journalRecorder } from '../session-road/recorder.ts';
import { createAllocatorWiring, type AllocatorWiring } from './index.ts';

/**
 * Место маршрута со слотом своей модели (`caps.sessionCap: 1`) при аренде другой задачи между её
 * шагами (прогон P11 15.11, ts-s-01). Настоящие: проводка распределителя над файлами мест машины,
 * журналы задач стенда и их свёртка, строка `route-lease` дороги. Подменён только реестр
 * маршрутов: из него читается одна ёмкость.
 */

const ROUTE = 'local:own';
let stand: Stand;
let wiring: AllocatorWiring;
let queueDir: string;
const notes: string[] = [];

beforeAll(async () => {
  stand = await startStand();
  queueDir = tempDir('lease-holders-machine-');
  wiring = createAllocatorWiring({
    layout: stand.layout,
    note: (event) => notes.push(event),
    registry: () => stand.registry,
    routes: () =>
      ({
        get: (id: string) => (id === ROUTE ? { id, caps: { sessionCap: 1 } } : undefined),
      }) as unknown as RouteRegistry,
    queueDir,
  });
});
afterAll(async () => {
  await wiring.stop();
  await stand.close();
  rmSync(queueDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

async function newTask(): Promise<LiveTask> {
  return stand.registry.create({ ...stand.registry.live(stand.taskId)!.state.created! });
}

/** Аренда своей модели, как её пишет дорога: ресурсы маршрута, затем строка `route-lease`. */
async function leaseOf(task: LiveTask): Promise<string[]> {
  const { sessionId } = seedSession(task, { stepKind: 'work' });
  const record = journalRecorder(task);
  const resources = [
    { rid: newId(), kind: 'model-slot' as const, ref: 'slot:own', release: 'task-end' as const },
    { rid: newId(), kind: 'tmpdir' as const, ref: 'lease-dir', release: 'task-end' as const },
  ];
  for (const r of resources) await record.created(r);
  journalLease(task, sessionId, {
    routeId: ROUTE,
    lease: { leaseId: newId(), routeId: ROUTE, model: 'm', resources },
  });
  return resources.map((r) => r.rid);
}

function ask(taskId: string): SeatAsk {
  return {
    taskId,
    stepId: newId(),
    unitId: newId(),
    stepKind: 'work',
    routeId: ROUTE,
    interactive: false,
    started: false,
    remainingMs: null,
    learnedMs: null,
  };
}

describe('allocator: seat of a slot route held by another task lease (P11 ts-s-01)', () => {
  it('refuses the seat while another task holds the slot, grants the holder, wakes and grants after release', async () => {
    const seats = wiring.conductor().seats;
    const holder = await newTask();
    const asker = await newTask();
    const rids = await leaseOf(holder);

    const refused = await seats.acquire(ask(asker.taskId));
    expect(refused).toMatchObject({
      granted: false,
      ticketId: null,
      reason: `route ${ROUTE} held by lease of task ${holder.taskId}`,
      holder: { taskId: holder.taskId, sessionId: null },
    });

    // Держатель слота свой следующий шаг получает: место не ждёт его же аренду.
    const own = ask(holder.taskId);
    const granted = await seats.acquire(own);
    expect(granted.granted).toBe(true);
    seats.release(own.taskId, own.stepId, 'test');

    // Аренда отпущена (родитель XL ушёл ждать детей): удар распределителя будит ждущих. Сперва
    // один удар поглощает смену мест машины (отпущенное место выше), чтобы будил только слот.
    let woke = 0;
    const off = seats.subscribe(() => (woke += 1));
    await waitWake(() => woke, 15_000);
    await new Promise((r) => setTimeout(r, 200));
    woke = 0;
    const record = journalRecorder(holder);
    for (const rid of rids) {
      holder.append({ kind: 'resource.released', actor: 'core', data: { rid } });
      record.verified(rid, 'gone');
    }
    await waitWake(() => woke, 15_000);
    off();
    expect(woke).toBeGreaterThan(0);

    const next = ask(asker.taskId);
    const after = await seats.acquire(next);
    expect(after.granted).toBe(true);
    seats.release(next.taskId, next.stepId, 'test');
  }, 45_000);

  it('a released-but-unconfirmed slot still holds the route; another route is never refused', async () => {
    const seats = wiring.conductor().seats;
    const holder = await newTask();
    const asker = await newTask();
    const [slot] = await leaseOf(holder);
    holder.append({ kind: 'resource.released', actor: 'core', data: { rid: slot! } });

    const refused = await seats.acquire(ask(asker.taskId));
    expect(refused).toMatchObject({ granted: false, holder: { taskId: holder.taskId } });

    const other = { ...ask(asker.taskId), routeId: 'cloud:x' };
    const got = await seats.acquire(other);
    expect(got.granted).toBe(true);
    seats.release(other.taskId, other.stepId, 'test');
    record(holder, slot!);
  });
});

async function waitWake(count: () => number, ms: number): Promise<void> {
  const deadline = Date.now() + ms;
  while (count() === 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
}

function record(task: LiveTask, rid: string): void {
  journalRecorder(task).verified(rid, 'gone');
}
