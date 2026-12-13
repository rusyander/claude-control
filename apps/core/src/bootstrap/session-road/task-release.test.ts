import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { deadPortUrl } from '../../__fixtures__/dead-port.ts';
import { createTaskRegistry } from '../../conductor/tasks.ts';
import { CREATED, deps, tempDir } from '../../journal/__fixtures__/journal-harness.ts';
import { newId } from '../../lib/ids/uuidv7.ts';
import { createStandRegistry, createStandWatch } from '../../verifier/stand/index.ts';
import { createSessionRoad, type RoadDeps } from './road.ts';
import { expectNoLeaks } from '../../routes/__fixtures__/no-leaks.ts';

/**
 * Конец задачи через дорогу сессии (ревью A2r5-F04, проводка): стенд ядра `task-end` снимается
 * `releaseTask` и снимается с наблюдения реестра стендов, который дорога получила. Процесс стенда
 * давно ушёл (pid с чужим временем старта), адрес здоровья — закрытый порт на 127.0.0.1: снятие,
 * чтение назад и реестр — настоящие; дороге даны только поля, которые читает конец задачи.
 */

const root = tempDir('task-release-');
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe('road releaseTask releases the core stand and detaches its watch (A2r5-F04)', () => {
  it('a stand row task-end → verified, the registry no longer watches the task', async () => {
    const registry = createTaskRegistry(join(root, 'tasks'), deps());
    const task = await registry.create(CREATED);
    const url = await deadPortUrl('/health');
    const rid = newId();
    task.append({
      kind: 'resource.created',
      actor: 'core',
      data: {
        rid,
        kind: 'stand',
        owner: 'core',
        release: 'task-end',
        ref: JSON.stringify({ pid: 999_999, start: 'gone-long-ago', health: url }),
      },
    });
    const stands = createStandRegistry();
    stands.attach(task.taskId, createStandWatch({ health: url, intervalMs: 60_000 }));
    const road = createSessionRoad({
      layout: { root: join(root, 'home'), token: join(root, 'home', 'token') },
      routes: { list: () => [], get: () => undefined },
      stands,
    } as unknown as RoadDeps);

    const released = await road.releaseTask(task);

    expectNoLeaks(released.leaks);
    expect(released.verified).toEqual([{ rid, fact: expect.stringMatching(/not answering/) }]);
    expect(released.unread).toEqual([]);
    expect(stands.get(task.taskId)).toBeUndefined();
    registry.closeAll();
  });
});
