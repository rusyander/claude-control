import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ResourceKind } from '@agentdeck/contracts/core/routes';
import { describe, expect, it } from 'vitest';
import { openFresh } from '../../journal/__fixtures__/journal-harness.ts';
import { readJournalLines } from '../../journal/read-lines.ts';
import type { LiveTask } from '../../journal/resume.ts';
import { newId } from '../../lib/ids/uuidv7.ts';
import type { MarkerSweep } from '../../platform/env-marker.ts';
import type { Liveness } from '../../platform/process-identity.ts';
import { releaseResource, type ReleaseDeps } from './release.ts';

/**
 * Каталог аренды своей модели после освобождения, кончившегося утечкой (ядро перезапускалось):
 * команда `release-resource` снимает его, только когда дерево сервера доказанно ушло. Хранитель
 * (`model-server`) не доказанно мёртв, жив потомок llama-server по метке дерева или поиск метки не
 * прочитан — отказ с причиной, каталог (и запись аренды в нём) на месте: по ней следующее ядро
 * находит сервер. Живость и поиск — подставные (граница ОС), решение — настоящее.
 */

const ROUTE = 'local:own';

/** Задача с арендой: слот, каталог (настоящий), хранитель, загрузка — все, кроме каталога, `leak`. */
async function leakedLease(): Promise<{
  task: LiveTask;
  dir: string;
  dirRid: string;
  serverRid: string;
}> {
  const { task } = await openFresh();
  const dir = mkdtempSync(join(tmpdir(), 'lease-held-'));
  const created = (kind: ResourceKind, ref: string): string => {
    const rid = newId();
    task.append({
      kind: 'resource.created',
      actor: 'core',
      data: { rid, kind, owner: 'core', release: 'task-end', ref },
    });
    return rid;
  };
  const slotRid = created('model-slot', 'slot:gpu');
  const dirRid = created('tmpdir', dir);
  const serverRid = created('model-server', 'pid 4242 start 777 http://127.0.0.1:50999');
  const loadRid = created('model-load', 'tiny-model@http://127.0.0.1:50999');
  task.append({
    kind: 'signal',
    actor: 'core',
    data: {
      signal: 'route-lease',
      severity: 'info',
      subject: newId(),
      detail: JSON.stringify({
        routeId: ROUTE,
        model: 'tiny-model',
        rids: [slotRid, dirRid, serverRid, loadRid],
      }),
    },
  });
  for (const rid of [slotRid, serverRid, loadRid])
    task.append({
      kind: 'resource.leak',
      actor: 'core',
      data: { rid, reason: 'lease is not held (core restarted?)' },
    });
  return { task, dir, dirRid, serverRid };
}

function deps(live: Liveness, found: Awaited<ReturnType<MarkerSweep>>) {
  const sweeps: { name: string; value: string; bornAfterMs?: number }[] = [];
  const asked: number[] = [];
  const d: ReleaseDeps = {
    isAlive: async (id) => (asked.push(id.pid), live),
    sweep: async (name, value, scope) => {
      sweeps.push({ name, value, ...(scope?.bornAfterMs === undefined ? {} : scope) });
      return found;
    },
  };
  return { d, sweeps, asked };
}

const refusal = (reason: string) => ({
  rejected: 'not-releasable',
  reason: `tmpdir belongs to a lease of route ${ROUTE}: ${reason}: released by its route`,
});

describe('release-resource on a leaked own-model lease dir: refused while any process of the lease tree may live', () => {
  it('keeper dead, a marked llama-server child alive → refused naming the child pid; the dir stays', async () => {
    const { task, dir, dirRid, serverRid } = await leakedLease();
    const { d, sweeps, asked } = deps('dead', { value: [{ pid: 5151, start: '888' }] });
    expect(await releaseResource(task, dirRid, d)).toEqual(
      refusal('its model server tree process pid 5151 is alive'),
    );
    expect(asked).toEqual([4242]);
    // Метка дерева — rid сервера; процессы старше каталога (заведён до сервера) её не несут.
    const dirAt = readJournalLines(task.dir, task.taskId).lines.find(
      (l) => l.kind === 'resource.created' && (l.data as { rid: string }).rid === dirRid,
    )?.at;
    expect(sweeps).toEqual([{ name: 'AGENTDECK_TREE', value: serverRid, bornAfterMs: dirAt }]);
    expect(existsSync(dir)).toBe(true);
  });

  it('keeper liveness unread → refused (doubt keeps), the tree is not searched; the dir stays', async () => {
    const { task, dir, dirRid } = await leakedLease();
    const { d, sweeps } = deps('unknown', { value: [] });
    expect(await releaseResource(task, dirRid, d)).toEqual(
      refusal('its model server pid 4242 is not proven dead (liveness unread)'),
    );
    expect(sweeps).toEqual([]);
    expect(existsSync(dir)).toBe(true);
  });

  it('keeper dead, the marker search unread → refused naming the read failure; the dir stays', async () => {
    const { task, dir, dirRid } = await leakedLease();
    const { d } = deps('dead', { unknown: 'env-marker sweep: exit 5' });
    expect(await releaseResource(task, dirRid, d)).toEqual(
      refusal('its model server tree is not proven gone (env-marker sweep: exit 5)'),
    );
    expect(existsSync(dir)).toBe(true);
  });

  it('keeper alive → refused naming the keeper pid, the tree is not searched', async () => {
    const { task, dirRid } = await leakedLease();
    const { d, sweeps } = deps('alive', { value: [] });
    expect(await releaseResource(task, dirRid, d)).toEqual(
      refusal('its model server pid 4242 is alive'),
    );
    expect(sweeps).toEqual([]);
  });

  it('keeper dead and no marked process → the dir is removed and read back', async () => {
    const { task, dir, dirRid } = await leakedLease();
    const { d } = deps('dead', { value: [] });
    expect(await releaseResource(task, dirRid, d)).toMatchObject({
      rid: dirRid,
      verified: expect.any(String),
    });
    expect(existsSync(dir)).toBe(false);
  });
});
