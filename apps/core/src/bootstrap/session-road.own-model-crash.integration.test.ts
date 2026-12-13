import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { JournalLine } from '@agentdeck/contracts/core/journal';
import { claudeRunFacts } from '@agentdeck/providers/claude';
import { liveRoot, type LiveRoot } from '../adapters/conformance/__fixtures__/live.ts';
import {
  fixturePath,
  installReplay,
  readDump,
} from '../adapters/conformance/__fixtures__/replay.ts';
import { applyCleanup, decideCleanup } from '../conductor/cleanup/cleanup.ts';
import { processCommand } from '../conductor/commands.ts';
import { commandEnv } from '../conductor/commands/__fixtures__/command-env.ts';
import { readHumanLedger } from '../conductor/human/ledger.ts';
import { anthropicBody } from '../hop-host/__fixtures__/hop-stand.ts';
import { CREATED, tempDir } from '../journal/__fixtures__/journal-harness.ts';
import type { LiveTask } from '../journal/resume.ts';
import { readJournalLines } from '../journal/read-lines.ts';
import { newId } from '../lib/ids/uuidv7.ts';
import type { CommandProof } from '../policy/authority/authority.ts';
import { createRouterClient } from '../routes/local/own/client.ts';
import { crashRunner, liveRunnerFiles } from '../routes/local/own/__fixtures__/fake-gpu.ts';
import { stopLeaseServers } from '../routes/local/own/__fixtures__/lease-sweep.ts';
import { ownDir, ownOptions } from '../routes/local/own/__fixtures__/own-options.ts';
import { createOwnRoute } from '../routes/local/own/own.ts';
import { createSlotQueue } from '../routes/local/own/slot.ts';
import { createRouteRegistry } from '../routes/registry.ts';
import { roadStart } from './__fixtures__/road-start.ts';
import { bootCore, type BootedCore } from './boot.ts';
import type { RoadStart } from './session-road.ts';
import type { Route } from '@agentdeck/contracts/core/routes';
import { expectNoLeaks } from '../routes/__fixtures__/no-leaks.ts';

/**
 * Модель аренды `local:own` упала под живым маршрутизатором — прогон P11 13.11 (ts-s-01, сборка
 * 11583): CUDA illegal memory access убил раннера посреди сеанса 2, маршрутизатор остался, и каждый
 * следующий сеанс задачи получал адрес к мёртвой модели — 400 «model is not loaded», шаг «no-outcome».
 * В конце задачи — две утечки: выгрузка «model is not running» и EBUSY каталога аренды (уборка конца
 * задачи снимала каталог, пока в нём жил хранитель сервера). Здесь всё настоящее: загрузка ядра,
 * дорога сессии, маршрут, хранитель, подставной маршрутизатор с раннером (тела отказов 11583), CLI —
 * запись живого Claude; «падение» — снятие раннера по номеру.
 */

const ASKED = 'Tiny-Model:27b';
const ROUTER_ID = 'Tiny-Model:27B';
const ROUTE = 'local:own';

const root = tempDir('road-own-crash-');
const layout = ownDir(join(root, 'own'));
const loadFail = join(root, 'load-fail');
let core: BootedCore;
let live: LiveRoot;
let bin: string;

beforeAll(async () => {
  const base = ownOptions(layout);
  const route = createOwnRoute({
    ...base,
    server: { ...base.server, env: { ...base.server.env, FAKE_LOAD_FAIL: loadFail } },
    models: [{ id: ASKED, path: layout.modelPath, sizeBytes: 2 ** 30, contextTokens: 4096 }],
    slots: createSlotQueue(),
  });
  core = await bootCore({
    home: join(root, 'core'),
    build: 'road-own-crash-test',
    panelAppData: null,
    loop: false,
    routes: createRouteRegistry([route]),
  });
  live = liveRoot('road-own-crash-');
  bin = join(live.root, 'bin');
  mkdirSync(bin, { recursive: true });
  installReplay(bin, claudeRunFacts.binary.command);
}, 60_000);

afterAll(async () => {
  await core?.stop();
  await stopLeaseServers(root);
  for (const r of await liveRunnerFiles(layout.vramDir)) process.kill(r.pid);
}, 120_000);

const envOf = (env: Record<string, string>, name: string): string | undefined =>
  Object.entries(env).find(([key]) => key.toUpperCase() === name)?.[1];

const argOf = (argv: string[], flag: string): string | undefined => {
  const at = argv.indexOf(flag);
  return at < 0 ? undefined : argv[at + 1];
};

async function ownTask(): Promise<LiveTask> {
  return core.registry.create({
    ...CREATED,
    allowedRoutes: [
      { adapter: claudeRunFacts.id, route: { kind: 'local', id: ROUTE }, modelPattern: '*' },
    ],
  });
}

function start(task: LiveTask, dump: string, lease?: RoadStart['lease']): RoadStart {
  return {
    ...roadStart({
      live,
      bin,
      task,
      adapterId: claudeRunFacts.id,
      fixture: fixturePath(claudeRunFacts.id, 'permit'),
      dump,
    }),
    routeId: ROUTE,
    model: ASKED,
    ...(lease ? { lease } : {}),
  };
}

/** Раннер «падает» (SIGKILL, выход без кода); маршрутизатор жив и называет сбой списком. */
async function crash(origin: string, vramDir = layout.vramDir): Promise<void> {
  const runners = await liveRunnerFiles(vramDir);
  expect(runners).toHaveLength(1);
  for (const r of runners) crashRunner(r.pid);
  const client = createRouterClient(origin);
  for (let i = 0; i < 200; i += 1) {
    if ((await client.models())[0]?.state === 'failed') return;
    await new Promise((done) => setTimeout(done, 25));
  }
  throw new Error('router never listed the crash');
}

const lines = (task: LiveTask): JournalLine[] => readJournalLines(task.dir, task.taskId).lines;
const signalsOf = (task: LiveTask, id: string) =>
  lines(task)
    .filter((l) => l.kind === 'signal' && (l.data as { signal: string }).signal === id)
    .map((l) => l.data as { severity: string; subject: string; detail: string });

describe('local:own model crashed under a live router: the next task session, task end (P11 13.11)', () => {
  it('after a core restart the attached session is consultable: a crash under the live router is reloaded on the journaled lease, the same address answers 200 (review 1h, R1)', async () => {
    const homeR = join(root, 'core-restart');
    const layoutR = ownDir(join(root, 'own-restart'));
    const optionsR = {
      ...ownOptions(layoutR),
      models: [{ id: ASKED, path: layoutR.modelPath, sizeBytes: 2 ** 30, contextTokens: 4096 }],
    };
    // Ядро A «падает»: без `shutdown` маршрута его сервер переживает остановку, как при крахе (P10).
    const { shutdown: _kept, ...routeA } = createOwnRoute({
      ...optionsR,
      slots: createSlotQueue(),
    });
    const routeB = createOwnRoute({ ...optionsR, slots: createSlotQueue() });
    const boot = (route: Route) =>
      bootCore({
        home: homeR,
        build: 'road-own-crash-restart-test',
        panelAppData: null,
        loop: false,
        routes: createRouteRegistry([route]),
      });
    const coreA = await boot(routeA as Route);
    let coreB: BootedCore | undefined;
    try {
      const task = await coreA.registry.create({
        ...CREATED,
        allowedRoutes: [
          { adapter: claudeRunFacts.id, route: { kind: 'local', id: ROUTE }, modelPattern: '*' },
        ],
      });
      const dump = join(live.root, `dump-${newId()}.json`);
      const got = await coreA.road.prepare(start(task, dump));
      if (!got.ok) throw new Error(got.reason);
      const p = got.prepared;
      const baseUrl = p.spec.endpoint?.endpoint.baseUrl ?? '';
      const launched = await coreA.road.launch(p);
      if (!launched.ok) throw new Error(launched.reason);
      coreA.road.started(p, launched.handle, launched.layer);
      for (let i = 0; i < 1200 && !readDump(dump); i += 1)
        await new Promise((r) => setTimeout(r, 25));
      if (!readDump(dump)) throw new Error('no CLI dump');
      await coreA.stop();

      // Ядро B: новая книга спроса, новый маршрут — всё о сеансе только из журнала и с диска.
      coreB = await boot(routeB);
      const opened = await coreB.registry.open(task.taskId);
      if (!('task' in opened)) throw new Error(opened.refused);
      const again = opened.task;
      const sessionId = p.start.sessionId;
      // Адрес — в строке сеанса, а не отдельным сигналом: на ленте нет лишней строки (ревью 1i, 🔴1).
      const startedLine = lines(again).find(
        (l) => l.kind === 'session.started' && l.sessionId === sessionId,
      );
      expect((startedLine?.data as { lease?: { baseUrl?: string } }).lease?.baseUrl).toBe(baseUrl);
      expect(
        lines(again)
          .filter((l) => l.kind === 'signal')
          .map((l) => l.data),
      ).not.toContainEqual(expect.objectContaining({ signal: 'route-endpoint' }));
      const session = coreB.road.attach({
        task: again,
        sessionId,
        adapter: p.adapter,
        handle: launched.handle,
        context: p.context,
        cwd: p.start.cwd,
        resumed: true,
      });
      await crash(baseUrl, layoutR.vramDir);
      // До правки: `null` без обращения к маршруту — модель так и лежала, повтор шёл в 400.
      expect(await coreB.road.consult(sessionId)).toBeNull();
      const reload = lines(again).find(
        (l) =>
          l.kind === 'decision' &&
          (l.data as { class: string }).class === 'endpoint' &&
          (l.data as { output: { kind?: string } }).output.kind === 'reload',
      );
      expect(reload?.data).toMatchObject({
        output: { kind: 'reload', model: ASKED, wire: ROUTER_ID, state: 'failed' },
      });
      expect(signalsOf(again, 'model-crashed').at(-1)?.detail).toMatch(/reloaded on lease/);
      const response = await fetch(`${baseUrl}/v1/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'anthropic-version': '2023-06-01' },
        body: JSON.stringify({ ...anthropicBody('hi'), model: ROUTER_ID }),
      });
      expect(response.status, await response.text()).toBe(200);
      await session.end('tree');
      await coreB.road.releaseTask(again);
    } finally {
      await coreA.stop().catch(() => undefined);
      await coreB?.stop();
      for (const r of await liveRunnerFiles(layoutR.vramDir)) process.kill(r.pid);
    }
  }, 180_000);

  it('the next session of the task gets the model reloaded on the same lease: its CLI turn answers 200, decision + model-crashed signal journaled', async () => {
    const task = await ownTask();
    try {
      const first = await core.road.prepare(start(task, join(live.root, `dump-${newId()}.json`)));
      if (!first.ok) throw new Error(first.reason);
      const baseUrl = first.prepared.spec.endpoint?.endpoint.baseUrl ?? '';
      await crash(baseUrl);

      const dump = join(live.root, `dump-${newId()}.json`);
      const second = await core.road.prepare(start(task, dump, first.prepared.lease));
      if (!second.ok) throw new Error(second.reason);
      const p = second.prepared;
      // Та же аренда: сервер тот же, слот не брался заново.
      expect(p.lease.leaseId).toBe(first.prepared.lease.leaseId);
      expect(p.spec.endpoint?.endpoint.baseUrl).toBe(baseUrl);
      const launched = await core.road.launch(p);
      if (!launched.ok) throw new Error(launched.reason);
      core.road.started(p, launched.handle, launched.layer);
      let got = readDump(dump);
      for (let i = 0; i < 1200 && !got; i += 1) {
        await new Promise((r) => setTimeout(r, 25));
        got = readDump(dump);
      }
      if (!got) throw new Error('no CLI dump');
      const sent = argOf(got.argv, '--model');
      expect(sent).toBe(ROUTER_ID);
      const response = await fetch(`${envOf(got.env, 'ANTHROPIC_BASE_URL')}/v1/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'anthropic-version': '2023-06-01' },
        body: JSON.stringify({ ...anthropicBody('hi'), model: sent }),
      });
      const text = await response.text();
      // До правки: 400 «model is not loaded» — адрес к мёртвой модели.
      expect(response.status, text).toBe(200);

      const reload = lines(task).find(
        (l) =>
          l.kind === 'decision' &&
          (l.data as { class: string }).class === 'endpoint' &&
          (l.data as { output: { kind?: string } }).output.kind === 'reload',
      );
      expect(reload?.data).toMatchObject({
        output: { kind: 'reload', model: ASKED, wire: ROUTER_ID, state: 'failed', exitCode: 1 },
      });
      const crashed = signalsOf(task, 'model-crashed');
      expect(crashed).toHaveLength(1);
      expect(crashed[0]).toMatchObject({ severity: 'warn', subject: ASKED });
      expect(crashed[0]?.detail).toMatch(
        /failed \(exit 1\) under live router .*; reloaded on lease/,
      );

      const session = core.road.attach({
        task,
        sessionId: p.start.sessionId,
        adapter: p.adapter,
        handle: launched.handle,
        context: p.context,
        cwd: p.start.cwd,
      });
      await session.end('tree');
    } finally {
      await core.road.releaseTask(task);
    }
  }, 120_000);

  it('the reload fails → the session is refused route_unavailable (environment), never launched on a dead model; task end proves the unload', async () => {
    const task = await ownTask();
    let released = false;
    try {
      const first = await core.road.prepare(start(task, join(live.root, `dump-${newId()}.json`)));
      if (!first.ok) throw new Error(first.reason);
      await crash(first.prepared.spec.endpoint?.endpoint.baseUrl ?? '');
      writeFileSync(loadFail, '');
      const second = await core.road.prepare(
        start(task, join(live.root, `dump-${newId()}.json`), first.prepared.lease),
      );
      expect(second.ok).toBe(false);
      expect(second.ok ? '' : second.reason).toMatch(
        /route_unavailable: model Tiny-Model:27b crashed .*; reload failed: router failed to load Tiny-Model:27B \(exit 3\)/,
      );
      expect(signalsOf(task, 'model-crashed').at(-1)?.detail).toMatch(/reload on lease .* failed/);

      // Конец задачи: выгрузка упавшей модели — 400 «model is not running», доказано списком.
      const out = await core.road.releaseTask(task);
      released = true;
      expectNoLeaks(out.leaks);
      const loadRid = first.prepared.lease.resources.find((r) => r.kind === 'model-load')?.rid;
      expect(out.verified).toContainEqual({
        rid: loadRid,
        fact: 'server lists no loaded model (1 listed; unload answered 400 «model is not running»)',
      });
    } finally {
      rmSync(loadFail, { force: true });
      if (!released) await core.road.releaseTask(task);
    }
  }, 120_000);

  it('task-end cleanup leaves the route lease dir to its route: no EBUSY leak while the router runs in it; the route then removes it', async () => {
    const task = await ownTask();
    let released = false;
    try {
      const first = await core.road.prepare(start(task, join(live.root, `dump-${newId()}.json`)));
      if (!first.ok) throw new Error(first.reason);
      const tmp = first.prepared.lease.resources.find((r) => r.kind === 'tmpdir');
      if (!tmp) throw new Error('lease without tmpdir');
      // Тот же вызов, что крючок конца задачи (`conductor-wiring/human.ts`), — раньше аренд.
      const decision = decideCleanup(readHumanLedger(task), { kind: 'task-end' });
      expect(decision.release.map((i) => i.rid)).not.toContain(tmp.rid);
      expect(decision.keep).toContainEqual({
        rid: tmp.rid,
        kind: 'tmpdir',
        why: 'tmpdir: route lease resource, released by its route',
      });
      const swept = await applyCleanup(task, decision);
      expectNoLeaks(swept.leaks);
      expect(lines(task).filter((l) => l.kind === 'resource.leak')).toEqual([]);

      const out = await core.road.releaseTask(task);
      released = true;
      expectNoLeaks(out.leaks);
      expect(out.verified).toContainEqual({ rid: tmp.rid, fact: 'lease dir removed' });
    } finally {
      if (!released) await core.road.releaseTask(task);
    }
  }, 120_000);

  it('release-resource on the route lease dir while its router runs in it → rejected not-releasable, named, dir intact, nothing journaled released; after the route released the lease → already-released', async () => {
    const task = await ownTask();
    let released = false;
    const proof = async (): Promise<CommandProof> => ({
      token: 'core',
      nonce: 'valid',
      peer: 'clear',
      signature: 'absent',
    });
    const command = (rid: string) =>
      processCommand(
        task,
        {
          cmdId: newId(),
          kind: 'release-resource',
          target: { taskId: task.taskId },
          fields: { rid },
          proof: {},
        },
        proof,
        commandEnv(),
      );
    try {
      const first = await core.road.prepare(start(task, join(live.root, `dump-${newId()}.json`)));
      if (!first.ok) throw new Error(first.reason);
      const tmp = first.prepared.lease.resources.find((r) => r.kind === 'tmpdir');
      const server = first.prepared.lease.resources.find((r) => r.kind !== 'tmpdir');
      if (!tmp || !server) throw new Error('lease without tmpdir or server');
      const got = await command(tmp.rid);
      expect(got).toMatchObject({ status: 'rejected', code: 'not-releasable' });
      expect(JSON.stringify(got)).toContain(
        `tmpdir belongs to a lease of route ${ROUTE}: resources ${server.rid}`,
      );
      expect(existsSync(tmp.ref)).toBe(true);
      expect(
        lines(task).filter(
          (l) =>
            (l.kind === 'resource.released' || l.kind === 'resource.leak') &&
            (l.data as { rid: string }).rid === tmp.rid,
        ),
      ).toEqual([]);

      const out = await core.road.releaseTask(task);
      released = true;
      expectNoLeaks(out.leaks);
      expect(await command(tmp.rid)).toMatchObject({
        status: 'rejected',
        code: 'already-released',
      });
    } finally {
      if (!released) await core.road.releaseTask(task);
    }
  }, 120_000);

  it('the route release ended in leaks (core restarted): the lease dir is refused only while its router lives, named; router dead → task-end cleanup and release-resource remove it', async () => {
    const task = await ownTask();
    const command = (rid: string) =>
      processCommand(
        task,
        {
          cmdId: newId(),
          kind: 'release-resource',
          target: { taskId: task.taskId },
          fields: { rid },
          proof: {},
        },
        async () => ({ token: 'core', nonce: 'valid', peer: 'clear', signature: 'absent' }),
        commandEnv(),
      );
    try {
      const first = await core.road.prepare(start(task, join(live.root, `dump-${newId()}.json`)));
      if (!first.ok) throw new Error(first.reason);
      const tmp = first.prepared.lease.resources.find((r) => r.kind === 'tmpdir');
      const server = first.prepared.lease.resources.find((r) => r.kind === 'model-server');
      if (!tmp || !server) throw new Error('lease without tmpdir or server');
      // Освобождение маршрута кончилось утечкой (`route/release.ts`: аренда не держится ядром —
      // «core restarted?»): те же строки, что пишет его регистратор, каталог не тронут.
      for (const r of first.prepared.lease.resources.filter((x) => x.kind !== 'tmpdir'))
        task.append({
          kind: 'resource.leak',
          actor: 'core',
          data: {
            rid: r.rid,
            reason: `lease ${first.prepared.lease.leaseId} is not held (core restarted?)`,
          },
        });

      // Маршрутизатор жив в каталоге: уборка пробует, снятие отказывает по живому серверу.
      const decision = decideCleanup(readHumanLedger(task), { kind: 'task-end' });
      expect(decision.release.map((i) => i.rid)).toContain(tmp.rid);
      const pid = /^pid (\d+) /.exec(server.ref)?.[1];
      const swept = await applyCleanup(task, decision);
      expect(swept.skipped).toContainEqual({
        rid: tmp.rid,
        reason: `not-releasable: tmpdir belongs to a lease of route ${ROUTE}: its model server pid ${pid} is alive: released by its route`,
      });
      expectNoLeaks(swept.leaks);
      const refused = await command(tmp.rid);
      expect(refused).toMatchObject({ status: 'rejected', code: 'not-releasable' });
      expect(JSON.stringify(refused)).toContain(`its model server pid ${pid} is alive`);
      expect(existsSync(tmp.ref)).toBe(true);

      // Сервер снят (по личности, мимо маршрута): каталог больше никто не держит — снимается.
      await stopLeaseServers(root);
      const again = decideCleanup(readHumanLedger(task), { kind: 'task-end' });
      expect(again.release.map((i) => i.rid)).toContain(tmp.rid);
      const removed = await command(tmp.rid);
      expect(removed).toMatchObject({
        status: 'applied',
        outcome: { rid: tmp.rid, verified: expect.any(String) },
      });
      expect(existsSync(tmp.ref)).toBe(false);
      expect(
        lines(task).some(
          (l) => l.kind === 'resource.verified' && (l.data as { rid: string }).rid === tmp.rid,
        ),
      ).toBe(true);
    } finally {
      await core.road.releaseTask(task);
    }
  }, 120_000);
});
