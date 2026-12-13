import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { claudeRunFacts } from '@agentdeck/providers/claude';
import type { RouteAcquireSpec } from '@agentdeck/contracts/core/routes';
import { liveRoot, type LiveRoot } from '../adapters/conformance/__fixtures__/live.ts';
import { fixturePath, installReplay } from '../adapters/conformance/__fixtures__/replay.ts';
import { CREATED, tempDir } from '../journal/__fixtures__/journal-harness.ts';
import type { LiveTask } from '../journal/resume.ts';
import { RouteRefused } from '../routes/lease.ts';
import { roadStart } from './__fixtures__/road-start.ts';
import { bootCore, type BootedCore } from './boot.ts';

/**
 * Сеанс делегата не встаёт в очередь за занятым местом карты своей модели (этап 18, F-118): дорога
 * несёт `noWait` в запросе аренды, а отказ `local_slot_busy` приходит исполнителю отказом со своим
 * видом `slot-busy` — не `route-unavailable` (сбой среды) и не обычным отказом.
 */

const ROUTE = 'stub:busy';
let core: BootedCore;
let live: LiveRoot;
let bin: string;
let task: LiveTask;
const asked: RouteAcquireSpec[] = [];

beforeAll(async () => {
  core = await bootCore({
    home: join(tempDir('road-no-wait-'), 'core'),
    build: 'road-no-wait-test',
    loop: false,
    routeConfig: { stub: [{ name: 'busy', models: ['stub-model'], script: ['ok'] }] },
  });
  live = liveRoot('road-no-wait-');
  bin = join(live.root, 'bin');
  mkdirSync(bin, { recursive: true });
  installReplay(bin, claudeRunFacts.binary.command);
  task = await core.registry.create({
    ...CREATED,
    allowedRoutes: [
      {
        adapter: claudeRunFacts.id,
        route: { kind: 'stub' as const, id: ROUTE },
        modelPattern: '*',
      },
    ],
  });
  // Место занято: запрос, не ждущий его, отказывается сразу; ждущий — нет (стенд держит его живым).
  const route = core.routes.get(ROUTE);
  if (!route) throw new Error(`no route ${ROUTE}`);
  const real = route.acquire.bind(route);
  route.acquire = async (spec, ...rest) => {
    asked.push(spec);
    if (spec.noWait) throw new RouteRefused('local_slot_busy', 'the local model slot is held');
    return real(spec, ...rest);
  };
}, 60_000);

afterAll(async () => {
  await core?.stop();
}, 60_000);

const startOf = (noWait: boolean) => ({
  ...roadStart({
    live,
    bin,
    task,
    adapterId: claudeRunFacts.id,
    fixture: fixturePath(claudeRunFacts.id, 'permit'),
    dump: join(live.root, 'dump.json'),
  }),
  routeId: ROUTE,
  ...(noWait ? { noWait: true } : {}),
});

describe('session road: a delegate session does not wait for a held local slot (F-118)', () => {
  it('noWait reaches the lease request and a held slot is a slot-busy refusal, not route-unavailable', async () => {
    asked.length = 0;
    const got = await core.road.prepare(startOf(true));
    expect(asked.map((spec) => spec.noWait)).toEqual([true]);
    expect(got.ok).toBe(false);
    if (got.ok) return;
    expect(got.kind).toBe('slot-busy');
    expect(got.reason).toMatch(/local model slot is held/);
  }, 60_000);

  it('control: a session without the flag asks the lease the old way and is prepared', async () => {
    asked.length = 0;
    const got = await core.road.prepare(startOf(false));
    expect(asked.map((spec) => spec.noWait)).toEqual([undefined]);
    expect(got.ok).toBe(true);
  }, 60_000);
});
