import { resolve } from 'node:path';
import type { CheckEntry, QueueTicket } from '@agentdeck/contracts/core/records';
import { afterEach, describe, expect, it } from 'vitest';
import { fixtureRegistry } from '../../verifier/__fixtures__/registry.ts';
import { makeHarness, type Harness } from './__fixtures__/harness.ts';
import { footprintOf } from './request/lease.ts';

/**
 * След копии в билете очереди (rr-l-01 e192c730): прогон раннера тестов несёт копию и пакеты, что он
 * трогает, — очередь по ним не пускает второй раннер в те же каталоги покрытия. Линт и типы следа не
 * несут: они идут рядом с тестами, иначе шлюз длился бы суммой проверок, а не самой долгой.
 */

const open: Harness[] = [];
afterEach(() => {
  for (const h of open.splice(0)) h.close();
});

type Enqueued = Parameters<Harness['queue']['enqueue']>[0];

const copyOf = (dir: string): string =>
  process.platform === 'win32' ? resolve(dir).toLowerCase() : resolve(dir);

describe('requestCheck: the queue ticket carries the copy footprint of a test run (rr-l-01 e192c730)', () => {
  it('requestCheck enqueues a footprint for a test-runner entry and none for lint', async () => {
    const h = await makeHarness();
    open.push(h);
    h.mode('pass');
    const seen: Enqueued[] = [];
    const enqueue = h.queue.enqueue.bind(h.queue);
    h.queue.enqueue = (t) => {
      seen.push(t);
      return enqueue(t);
    };
    const tests = await h.service.requestCheck(h.req());
    expect(tests.kind).toBe('ran');
    const lint = await h.service.requestCheck(h.req({ checkId: 'lint' }));
    expect(lint.kind).toBe('ran');
    expect(seen).toHaveLength(2);
    expect(seen[0]?.footprint).toEqual({ copy: copyOf(h.req().copyDir), units: ['app'] });
    expect(seen[1]).not.toHaveProperty('footprint');
  });

  it('a whole-repo test run is scoped by its selected packages, else by the unit of its cwd, else the whole copy', () => {
    const units = fixtureRegistry().units;
    const runner = (over: Partial<CheckEntry>): CheckEntry =>
      ({
        id: 'ci:x',
        class: 'test-runner',
        cwd: '',
        unit: 'project',
        report: 'vitest',
        ...over,
      }) as CheckEntry;
    const at = (entry: CheckEntry, unit = '.'): QueueTicket['footprint'] =>
      footprintOf(entry, unit, 'C:\\Work\\Copy', units, 'win32');
    expect(at(runner({ selects: ['admin', 'shared'] }))).toEqual({
      copy: resolve('C:\\Work\\Copy').toLowerCase(),
      units: ['admin', 'shared'],
    });
    expect(at(runner({ cwd: 'apps/app' }))?.units).toEqual(['app']);
    expect(at(runner({ cwd: 'apps/app/src' }))?.units).toEqual(['app']);
    expect(at(runner({}))?.units).toBe('all');
    expect(at(runner({ cwd: 'tools' }))?.units).toBe('all');
    // Пакетная единица — сама единица, даже когда селектор записи шире.
    expect(at(runner({ selects: ['admin'] }), 'shared')?.units).toEqual(['shared']);
    // Не раннер тестов (нет filter/report/retry) — следа нет.
    expect(at({ ...runner({}), report: undefined, class: 'static' })).toBeUndefined();
    // Не win32: путь как есть, регистр не сводится.
    expect(footprintOf(runner({}), '.', '/Work/Copy', units, 'linux')?.copy).toBe(
      resolve('/Work/Copy'),
    );
  });
});
