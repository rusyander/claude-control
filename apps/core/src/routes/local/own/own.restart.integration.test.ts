import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  CORE_STOP_ABORT,
  type RouteLease,
  type RouteResource,
} from '@agentdeck/contracts/core/routes';
import { RouteAborted } from '../../lease.ts';
import { createSlotQueue, type SlotQueue } from './slot.ts';
import { hasValue } from '../../../platform/os-kind.ts';
import { identityOfPid } from '../../../platform/process-identity.ts';
import {
  alive,
  BASE_USED,
  fakeGpu,
  identityNow,
  livenessNow,
  RUNNER_BYTES,
} from './__fixtures__/fake-gpu.ts';
import { ownDir, realStartToken } from './__fixtures__/own-options.ts';
import {
  liveRunners,
  recorder,
  restartKit,
  serverPid,
  settle,
  until,
  waitFiles,
} from './__fixtures__/restart-kit.ts';
import { expectNoLeaks } from '../../__fixtures__/no-leaks.ts';

/**
 * P10 для `local:own` (11 R:PR-04): ядро убито, когда слот держит аренда с загруженной моделью,
 * а второй запрос ждёт в очереди. Перезапущенное ядро — новый экземпляр маршрута над тем же
 * каталогом аренд: тот же сервер (pid), вторая загрузка не начинается, ждущий не теряет места,
 * слот никогда не выдан двоим. Чужой процесс (номер занят другим) не останавливается.
 */

const root = mkdtempSync(join(tmpdir(), 'own-restart-'));
const { cleanup, track, restartedRoute, killedCore, sweep } = restartKit(root);

afterAll(sweep, 120_000);

describe('P10 local:own — the core dies mid-lease, the model server and the slot queue survive it', () => {
  it('P10 local:own: restarted core re-attaches to the same server (no second server or load); the queued request keeps its place, is granted only after release, never two at once', async () => {
    const { layout, lease, endpoint } = await killedCore('queue');
    const server = await identityNow(serverPid(lease));
    expect(await liveRunners(layout)).toHaveLength(1);

    const { route, slots } = restartedRoute(layout);
    expect(await route.endpoint(lease, recorder().record)).toEqual(endpoint);
    const models = await fetch(`${endpoint.baseUrl}/models`);
    expect(models.status).toBe(200);

    const granted: string[] = [];
    const r = recorder();
    // Новый запрос приходит РАНЬШЕ вернувшегося ждущего — и всё равно проходит после него.
    const fresh = track(route.acquire({ taskId: 'fresh', model: 'tiny-model' }, r.record)).then(
      (l) => (granted.push('fresh'), l),
    );
    await settle(100);
    const queued = track(route.acquire({ taskId: 'queued', model: 'tiny-model' }, r.record)).then(
      (l) => (granted.push('queued'), l),
    );
    // Оба запроса сначала ждут возврата состояния (снимки процессов): под нагрузкой это секунды,
    // поэтому — ожидание события с пределом, не пауза. Место «queued» и порядок выдачи
    // проверяются ниже: потерянное место встало бы в очередь заново, за «fresh».
    expect(await until(() => slots.waiting('gpu') === 2, 30_000)).toBe(true);
    expect(granted).toEqual([]);
    expect(slots.waiting('gpu')).toBe(2);
    expect(await liveRunners(layout)).toHaveLength(1);
    expect(await livenessNow(server)).toBe('alive');

    const released = await route.release(lease, r.record);
    expectNoLeaks(released.leaks);
    expect(r.events).toEqual([
      expect.stringMatching(/^verified:server lists no loaded model/),
      expect.stringMatching(/^verified:tree stopped: \d+ processes/),
      'verified:lease dir removed',
      expect.stringMatching(/^verified:vram back: used 1\.00 GiB vs baseline 1\.00 GiB/),
    ]);
    expect(await livenessNow(server)).toBe('dead');

    const second = await queued;
    expect(granted).toEqual(['queued']);
    expect(await liveRunners(layout)).toHaveLength(1);
    await settle();
    expect(granted).toEqual(['queued']);
    expectNoLeaks((await route.release(second, r.record)).leaks);

    const third = await fresh;
    expect(granted).toEqual(['queued', 'fresh']);
    expect(await liveRunners(layout)).toHaveLength(1);
    expectNoLeaks((await route.release(third, r.record)).leaks);
    expect(slots.held('gpu')).toBe(false);
    expect(await liveRunners(layout)).toEqual([]);
    // Места ждущих сняты вместе с выдачей слота.
    expect(readdirSync(join(layout.workRoot, '.slot-waiting'))).toEqual([]);
  }, 120_000);

  it('P10 local:own: a core stop aborting the slot wait (core-stop reason) keeps the waiter’s place — the restarted core grants it before a newer request; a task cancel removes the place', async () => {
    const { layout, lease } = await killedCore('stop-wait', 'stop');
    const cancelled = await killedCore('cancel-wait', 'cancel');
    // Отмена задачи — отказ от ожидания: места на диске нет.
    expect(cancelled.gone).toBe('RouteAborted');
    expect(waitFiles(cancelled.layout)).toEqual([]);

    const files = waitFiles(layout);
    expect(files).toHaveLength(1);
    const place = JSON.parse(
      readFileSync(join(layout.workRoot, '.slot-waiting', files[0]!), 'utf8'),
    ) as { rank: number; taskId: string };
    expect(place.taskId).toBe('queued');

    const { route, slots } = restartedRoute(layout);
    const r = recorder();
    await route.endpoint(lease, r.record);
    const granted: string[] = [];
    const fresh = track(route.acquire({ taskId: 'fresh', model: 'tiny-model' }, r.record)).then(
      (l) => (granted.push('fresh'), l),
    );
    await settle(100);
    const queued = track(route.acquire({ taskId: 'queued', model: 'tiny-model' }, r.record)).then(
      (l) => (granted.push('queued'), l),
    );
    expect(await until(() => slots.waiting('gpu') === 2, 30_000)).toBe(true);
    // Вернувшийся ждущий стоит на прежнем ранге: тот же файл места, ранг не переписан.
    expect(
      (
        JSON.parse(readFileSync(join(layout.workRoot, '.slot-waiting', files[0]!), 'utf8')) as {
          rank: number;
        }
      ).rank,
    ).toBe(place.rank);

    expectNoLeaks((await route.release(lease, r.record)).leaks);
    const second = await queued;
    expect(granted).toEqual(['queued']);
    expectNoLeaks((await route.release(second, r.record)).leaks);
    const third = await fresh;
    expect(granted).toEqual(['queued', 'fresh']);
    expectNoLeaks((await route.release(third, r.record)).leaks);
  }, 180_000);

  it('P10 local:own: clean core shutdown releases the re-attached lease by the full protocol; the slot is free after it', async () => {
    const { layout, lease } = await killedCore('shutdown');
    const server = await identityNow(serverPid(lease));
    const { route, slots } = restartedRoute(layout);
    const r = recorder();
    const done = await route.shutdown(r.record);
    expectNoLeaks(done.leaks);
    expect(done.verified).toHaveLength(4);
    expect(await livenessNow(server)).toBe('dead');
    expect(await liveRunners(layout)).toEqual([]);
    expect(slots.held('gpu')).toBe(false);
    expect(await route.shutdown(r.record)).toEqual({ verified: [], leaks: [] });
  }, 120_000);

  it('P10 local:own: a core-stop abort that lands after the slot was granted still drops the wait file — the place was used', async () => {
    const layout = ownDir(mkdtempSync(join(root, 'granted-stop-')));
    const real = createSlotQueue();
    const stop = new AbortController();
    // Остановка ядра приходит между выдачей слота ждущему и концом его ожидания: место уже
    // использовано, держать его для следующего ядра нельзя — иначе задача встала бы дважды.
    const slots: SlotQueue = {
      ...real,
      acquire: async (key, signal, rank) => {
        const hold = await real.acquire(key, signal, rank);
        if (rank !== undefined) stop.abort(CORE_STOP_ABORT);
        return hold;
      },
    };
    const { route } = restartedRoute(layout, { slots });
    const r = recorder();
    const first = await track(route.acquire({ taskId: 'first', model: 'tiny-model' }, r.record));
    const queued = track(
      route.acquire({ taskId: 'queued', model: 'tiny-model', signal: stop.signal }, r.record),
    ).catch((e: unknown) => e);
    expect(await until(() => waitFiles(layout).length === 1, 30_000)).toBe(true);
    expectNoLeaks((await route.release(first, r.record)).leaks);
    const gone = await queued;
    expect(stop.signal.reason).toBe(CORE_STOP_ABORT);
    expect(gone).toBeInstanceOf(RouteAborted);
    expect(waitFiles(layout)).toEqual([]);
  }, 120_000);

  it('P10 local:own: a lease record whose pid now belongs to another process → slot free, release stops nothing, that process lives', async () => {
    const layout = ownDir(mkdtempSync(join(root, 'reused-')));
    const foreign = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      stdio: 'ignore',
      windowsHide: true,
    });
    const foreignPid = foreign.pid ?? 0;
    cleanup.push(foreignPid);
    const workDir = join(layout.workRoot, 'old-lease');
    const resources: RouteResource[] = [
      { rid: 'slot', kind: 'model-slot', ref: 'slot:gpu', release: 'task-end' },
      { rid: 'srv', kind: 'model-server', ref: '', release: 'task-end' },
    ];
    // Старт прошлого сервера — токен настоящего вида и старше чужого процесса: номер переиспользован.
    const oldStart = await realStartToken();
    const server = {
      identity: { pid: foreignPid, start: oldStart },
      origin: 'http://127.0.0.1:9',
      port: 9,
      marker: 'srv',
    };
    resources[1]!.ref = `pid ${foreignPid} start ${oldStart} ${server.origin}`;
    mkdirSync(workDir, { recursive: true });
    writeFileSync(
      join(workDir, 'lease.json'),
      JSON.stringify({
        v: 1,
        leaseId: 'old-lease',
        routeId: 'local:own',
        model: 'tiny-model',
        dialect: 'openai-chat',
        slotKey: 'gpu',
        resources,
        baselineUsedBytes: 1024 ** 3,
        server,
      }),
    );
    const { route, slots } = restartedRoute(layout);
    const r = recorder();
    // Слот свободен: аренда с мёртвым по личности сервером его не держит.
    const fresh = await route.acquire({ taskId: 'fresh', model: 'tiny-model' }, r.record);
    expect(slots.waiting('gpu')).toBe(0);
    const old = { leaseId: 'old-lease', routeId: 'local:own', model: 'tiny-model', resources };
    const outcome = await route.release(old, r.record);
    // Сервер мёртв по личности: в дереве нечего останавливать, чужой процесс жив. Слот ушёл при
    // возврате и занят «fresh» — память карты его модели не называется утечкой этой аренды.
    expect(outcome).toEqual({
      verified: [
        { rid: 'srv', fact: 'tree stopped: 0 processes (0 by marker), none alive' },
        {
          rid: 'slot',
          fact: 'slot returned at restore: model server dead by identity; vram read-back not attributable: slot gpu now held by another lease',
        },
      ],
      leaks: [],
    });
    expect(alive(foreignPid)).toBe(true);
    expectNoLeaks((await route.release(fresh, r.record)).leaks);
    foreign.kill();
  }, 120_000);

  it('P10 local:own: a journal lease whose server ref differs from the lease record is foreign → every resource a leak, the recorded live process is not stopped', async () => {
    const layout = ownDir(mkdtempSync(join(root, 'mismatch-')));
    const foreign = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      stdio: 'ignore',
      windowsHide: true,
    });
    const foreignPid = foreign.pid ?? 0;
    cleanup.push(foreignPid);
    const identity = await identityOfPid(foreignPid);
    if (!hasValue(identity)) throw new Error(`identity of ${foreignPid} unread`);
    const workDir = join(layout.workRoot, 'rec-lease');
    mkdirSync(workDir, { recursive: true });
    const origin = 'http://127.0.0.1:9';
    writeFileSync(
      join(workDir, 'lease.json'),
      JSON.stringify({
        v: 1,
        leaseId: 'rec-lease',
        routeId: 'local:own',
        model: 'tiny-model',
        dialect: 'openai-chat',
        slotKey: 'gpu',
        resources: [],
        server: { identity: identity.value, origin, port: 9, marker: 'srv' },
      }),
    );
    const { route } = restartedRoute(layout);
    const journal: RouteLease = {
      leaseId: 'rec-lease',
      routeId: 'local:own',
      model: 'tiny-model',
      resources: [
        { rid: 'srv', kind: 'model-server', ref: `pid 1 start x ${origin}`, release: 'task-end' },
      ],
    };
    // Ссылка аренды не совпала с записью — сервера нет, адреса нет (F-73).
    expect(await route.endpoint(journal, recorder().record)).toBeNull();
    const r = recorder();
    const outcome = await route.release(journal, r.record);
    expect(outcome).toEqual({
      verified: [],
      leaks: [{ rid: 'srv', reason: 'lease rec-lease is not held by local:own (core restarted?)' }],
    });
    expect(alive(foreignPid)).toBe(true);
    foreign.kill();
  }, 60_000);

  it('P10 local:own: a server recorded but never journaled (core died between) is still ours — release stops it under its marker rid', async () => {
    const layout = ownDir(mkdtempSync(join(root, 'unjournaled-')));
    const first = restartedRoute(layout);
    const lease = await first.route.acquire(
      { taskId: 't', model: 'tiny-model' },
      recorder().record,
    );
    const pid = serverPid(lease);
    const server = await identityNow(pid);
    cleanup.push(pid, ...(await liveRunners(layout)));
    // Журнал успел только слот и каталог: сервера и загрузки в нём нет.
    const journal: RouteLease = {
      ...lease,
      resources: lease.resources.filter((x) => x.kind === 'model-slot' || x.kind === 'tmpdir'),
    };
    const restarted = restartedRoute(layout);
    const r = recorder();
    const outcome = await restarted.route.release(journal, r.record);
    expectNoLeaks(outcome.leaks);
    expect(r.events[0]).toMatch(/^verified:tree stopped: \d+ processes/);
    expect(outcome.verified[0]?.rid).toBe(
      lease.resources.find((x) => x.kind === 'model-server')?.rid,
    );
    expect(await livenessNow(server)).toBe('dead');
    expect(await liveRunners(layout)).toEqual([]);
  }, 120_000);

  // Проверки «сервер не жив» выше читают `alive`: зомби — не живой, как и для таблицы ядра.
  it.runIf(process.platform === 'linux')(
    'P10 local:own fixture: an exited child its parent never reaps (zombie) reads not alive',
    async () => {
      const holder = spawn('sh', ['-c', 'sleep 0.2 & echo $!; exec sleep 30'], {
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      try {
        const line = await new Promise<string>((done) =>
          holder.stdout.once('data', (chunk) => done(String(chunk))),
        );
        const zombie = Number(line.trim());
        const stateOf = (): string => {
          const stat = readFileSync(`/proc/${zombie}/stat`, 'utf8');
          return stat.slice(stat.lastIndexOf(')') + 2).charAt(0);
        };
        expect(await until(() => stateOf() === 'Z', 10_000)).toBe(true);
        expect(alive(zombie)).toBe(false);
      } finally {
        holder.kill('SIGKILL');
      }
    },
  );

  // Чтение памяти карты после освобождения: номер давно снятого раннера достался чужому процессу.
  it('P10 local:own fixture: a runner file whose pid now belongs to a process started after the file was written (pid reused) holds no card memory; a runner alive since before its file does', async () => {
    const dir = mkdtempSync(join(root, 'vram-reuse-'));
    const other = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      stdio: 'ignore',
      windowsHide: true,
    });
    const pid = other.pid ?? 0;
    cleanup.push(pid);
    try {
      expect(hasValue(await identityOfPid(pid))).toBe(true);
      const gpu = fakeGpu(dir);
      const used = async (): Promise<number> => {
        const fact = await gpu();
        if (!hasValue(fact)) throw new Error('fake gpu unread');
        return fact.value.devices[0]?.usedBytes ?? -1;
      };
      const file = join(dir, `${pid}.json`);
      // Файл записан за минуту до старта процесса с этим номером — это не тот раннер.
      writeFileSync(
        file,
        JSON.stringify({ pid, bytes: RUNNER_BYTES, writtenAt: Date.now() - 60_000 }),
      );
      expect(await used()).toBe(BASE_USED);
      // Тот же процесс, файл записан после его старта — раннер, память держит.
      writeFileSync(file, JSON.stringify({ pid, bytes: RUNNER_BYTES, writtenAt: Date.now() }));
      expect(await used()).toBe(BASE_USED + RUNNER_BYTES);
    } finally {
      other.kill();
    }
  }, 60_000);
});
