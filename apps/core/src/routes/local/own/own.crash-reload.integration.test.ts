import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import type {
  RouteDecisionRecord,
  RouteRecorder,
  RouteResource,
  RouteSignalRecord,
} from '@agentdeck/contracts/core/routes';
import { RouteAborted, RouteRefused } from '../../lease.ts';
import { createRouterClient } from './client.ts';
import { createOwnRoute, type OwnRouteOptions } from './own.ts';
import { readLeaseState } from './lease-state.ts';
import { createSlotQueue } from './slot.ts';
import {
  crashRunner,
  fakeGpu,
  GIB,
  liveRunnerFiles,
  RUNNER_BYTES,
} from './__fixtures__/fake-gpu.ts';
import { stopLeaseServers } from './__fixtures__/lease-sweep.ts';
import { expectNoLeaks } from '../../__fixtures__/no-leaks.ts';

/**
 * Модель аренды упала под живым маршрутизатором (прогон P11 13.11, сборка 11583: CUDA illegal
 * memory access убил раннера, маршрутизатор остался; каждый следующий сеанс задачи получал 400
 * «model is not loaded», шаг — «no-outcome»). Здесь всё настоящее: маршрут, хранитель,
 * подставной маршрутизатор с раннером-потомком; «падение» — снятие раннера по номеру (код ≠ 0),
 * маршрутизатор отвечает телами 11583. Адрес сеанса задачи выдаётся только после перезагрузки на
 * той же аренде; перезагрузка не вышла — отказ среды `route_unavailable`; вид удержания
 * (`wireName: false`) не перезагружает; выгрузка упавшей модели доказывается списком.
 */

const ROUTER = fileURLToPath(new URL('./__fixtures__/fake-router.mjs', import.meta.url));
const root = mkdtempSync(join(tmpdir(), 'own-crash-'));
const vramDirs: string[] = [];

function harness(
  name: string,
  extra: Partial<OwnRouteOptions> = {},
  env: Record<string, string> = {},
) {
  const dir = mkdtempSync(join(root, `${name}-`));
  const vramDir = join(dir, 'vram');
  mkdirSync(vramDir);
  writeFileSync(join(dir, 'model.gguf'), 'GGUF fake model bytes');
  vramDirs.push(vramDir);
  const hold = join(dir, 'load-hold');
  const fail = join(dir, 'load-fail');
  const listHang = join(dir, 'models-hang');
  const calls = (): string[] => {
    const log = join(vramDir, 'router-calls.log');
    return existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : [];
  };
  const events: string[] = [];
  const resources: RouteResource[] = [];
  const decisions: RouteDecisionRecord[] = [];
  const signals: RouteSignalRecord[] = [];
  const record: RouteRecorder = {
    decision: (d) => {
      events.push(`decision:${d.class}`);
      decisions.push(d);
    },
    created: (r) => {
      events.push(`created:${r.kind}`);
      resources.push(r);
    },
    verified: (rid, fact) => {
      events.push(`verified:${resources.find((r) => r.rid === rid)?.kind}:${fact}`);
    },
    leak: (rid, reason) => {
      events.push(`leak:${resources.find((r) => r.rid === rid)?.kind}:${reason}`);
    },
    signal: (s) => {
      events.push(`signal:${s.signal}`);
      signals.push(s);
    },
  };
  const options: OwnRouteOptions = {
    server: {
      command: process.execPath,
      leadArgs: [ROUTER],
      env: {
        FAKE_VRAM_DIR: vramDir,
        FAKE_ROUTER_MODE: 'normal',
        FAKE_VRAM_BYTES: String(RUNNER_BYTES),
        FAKE_LOAD_HOLD: hold,
        FAKE_LOAD_FAIL: fail,
        FAKE_MODELS_HANG: listHang,
        ...env,
      },
    },
    models: [
      { id: 'tiny-model', path: join(dir, 'model.gguf'), sizeBytes: 1 * GIB, contextTokens: 4096 },
    ],
    workRoot: join(dir, 'leases'),
    gpu: fakeGpu(vramDir),
    ram: () => ({ totalBytes: 32 * GIB, freeBytes: 16 * GIB }),
    slots: createSlotQueue(),
    settleMs: 2_000,
    loadTimeoutMs: 15_000,
    ...extra,
  };
  const route = createOwnRoute(options);
  /** Тот же каталог аренд и сервер, вид удержания панели: имя на проводе не спрашивается. */
  const holdView = createOwnRoute({ ...options, slots: createSlotQueue(), wireName: false });
  /** Ядро после перезапуска: тот же каталог аренд, своей перезагрузки по аренде у него нет. */
  const restarted = createOwnRoute({ ...options, slots: createSlotQueue() });
  /** Раннер «падает»: SIGKILL (выход без кода), маршрутизатор живёт и называет сбой списком. */
  const crash = async (origin: string): Promise<void> => {
    const runners = await liveRunnerFiles(vramDir);
    expect(runners).toHaveLength(1);
    for (const r of runners) crashRunner(r.pid);
    const client = createRouterClient(origin);
    for (let i = 0; i < 200; i += 1) {
      const row = (await client.models())[0];
      if (row?.state === 'failed') return;
      await new Promise((done) => setTimeout(done, 25));
    }
    throw new Error('router never listed the crash');
  };
  /**
   * Перезагрузка прежнего ядра дошла до маршрутизатора (второй `/models/load`). Срок с запасом и
   * отказ вслух: под нагрузкой всего набора чтения живости шли дольше прежних молчаливых 5 с, новое
   * ядро заставало модель ещё `failed` и перезагружало само — тест падал чужим текстом (шлюз 07.12).
   */
  const reloadReached = async (): Promise<void> => {
    for (const end = Date.now() + 30_000; Date.now() < end;) {
      if (calls().length >= 2) return;
      await new Promise((done) => setTimeout(done, 25));
    }
    throw new Error(`reload never reached the router: calls ${JSON.stringify(calls())}`);
  };
  return {
    route,
    holdView,
    restarted,
    record,
    events,
    decisions,
    signals,
    calls,
    crash,
    reloadReached,
    hold,
    fail,
    listHang,
    workRoot: options.workRoot,
  };
}

afterAll(async () => {
  await stopLeaseServers(root);
  for (const dir of vramDirs) for (const r of await liveRunnerFiles(dir)) process.kill(r.pid);
}, 120_000);

const chat = (baseUrl: string, model: string) =>
  fetch(`${baseUrl}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model, messages: [{ role: 'user', content: 'hi' }] }),
  });

/** Управляющий вызов маршрутизатора мимо маршрута: `/models/load|unload { model }`. */
const control = (baseUrl: string, path: string, model: string) =>
  fetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model }),
  });

/** Адрес сервера единственной аренды каталога — из записи аренды (ядро пишет её до загрузки). */
function leaseOrigin(workRoot: string): string | undefined {
  if (!existsSync(workRoot)) return undefined;
  for (const name of readdirSync(workRoot)) {
    if (name.startsWith('.')) continue;
    const origin = readLeaseState(join(workRoot, name))?.server?.origin;
    if (origin) return origin;
  }
  return undefined;
}

describe('own endpoint of the local route after the leased model crashed under a live router (b11583, P11 13.11)', () => {
  it('the task session endpoint reloads the model on the same lease before the address: decision, model-crashed signal, chat 200', async () => {
    const h = harness('reload');
    const lease = await h.route.acquire({ taskId: 't1', model: 'tiny-model' }, h.record);
    const first = await h.route.endpoint(lease, h.record);
    if (!first) throw new Error('no endpoint');
    await h.crash(first.baseUrl);
    // Как в прогоне: адрес жив, модель — нет; маршрутизатор отвечает телом 11583.
    const dead = await chat(first.baseUrl, 'tiny-model');
    expect(dead.status).toBe(400);
    expect(await dead.json()).toEqual({
      error: { code: 400, message: 'model is not loaded', type: 'invalid_request_error' },
    });

    h.events.length = 0;
    const again = await h.route.endpoint(lease, h.record);
    expect(again?.baseUrl).toBe(first.baseUrl);
    expect((await chat(first.baseUrl, 'tiny-model')).status).toBe(200);
    expect(h.events).toEqual(['decision:endpoint', 'signal:model-crashed']);
    expect(h.decisions.at(-1)).toMatchObject({
      class: 'endpoint',
      output: { kind: 'reload', model: 'tiny-model', state: 'failed', exitCode: 1 },
      reasons: [
        expect.stringMatching(/^model crashed: tiny-model failed \(exit 1\) under live router /),
        expect.stringContaining(`reload on lease ${lease.leaseId}`),
      ],
    });
    expect(h.signals).toEqual([
      {
        signal: 'model-crashed',
        severity: 'warn',
        subject: 'tiny-model',
        detail: expect.stringMatching(
          new RegExp(
            `failed \\(exit 1\\) under live router .*; reloaded on lease ${lease.leaseId} in \\d+ ms$`,
          ),
        ),
      },
    ]);
    // Та же аренда и тот же сервер: второй загрузки слота нет, только повтор `load`.
    expect(h.calls()).toEqual(['/models/load tiny-model', '/models/load tiny-model']);
    expect(lease.resources.map((r) => r.kind)).toEqual([
      'model-slot',
      'tmpdir',
      'model-server',
      'model-load',
    ]);
    const outcome = await h.route.release(lease, h.record);
    expectNoLeaks(outcome.leaks);
  }, 60_000);

  it('the reload never loads within the load timeout → refused route_unavailable naming the crash, never a dead address', async () => {
    const h = harness('timeout', { loadTimeoutMs: 1_500 });
    const lease = await h.route.acquire({ taskId: 't2', model: 'tiny-model' }, h.record);
    const first = await h.route.endpoint(lease, h.record);
    if (!first) throw new Error('no endpoint');
    await h.crash(first.baseUrl);
    writeFileSync(h.hold, '');
    const started = Date.now();
    const refusal = await h.route.endpoint(lease, h.record).catch((e: unknown) => e);
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(refusal).toBeInstanceOf(RouteRefused);
    expect(refusal).toMatchObject({ code: 'route_unavailable' });
    expect((refusal as RouteRefused).reason).toMatch(
      /^model tiny-model crashed \(tiny-model failed \(exit 1\) under live router .*\); reload failed: router: tiny-model loaded not reached in 1500 ms$/,
    );
    expect(h.signals.at(-1)?.detail).toMatch(
      /reload on lease .* failed: router: tiny-model loaded not reached/,
    );
  }, 60_000);

  it('the reload fails at load → refused route_unavailable; release still proves the dead model unloaded', async () => {
    const h = harness('fail');
    const lease = await h.route.acquire({ taskId: 't3', model: 'tiny-model' }, h.record);
    const first = await h.route.endpoint(lease, h.record);
    if (!first) throw new Error('no endpoint');
    await h.crash(first.baseUrl);
    writeFileSync(h.fail, '');
    const refusal = await h.route.endpoint(lease, h.record).catch((e: unknown) => e);
    expect(refusal).toMatchObject({ code: 'route_unavailable' });
    expect((refusal as RouteRefused).reason).toMatch(
      /reload failed: router failed to load tiny-model \(exit 3\)$/,
    );
    h.events.length = 0;
    const outcome = await h.route.release(lease, h.record);
    expectNoLeaks(outcome.leaks);
    expect(h.events[0]).toBe(
      'verified:model-load:server lists no loaded model (1 listed; unload answered 400 «model is not running»)',
    );
  }, 60_000);

  it('the task is cancelled while the reload waits → RouteAborted at the next poll, not at the timeout', async () => {
    const h = harness('abort');
    const lease = await h.route.acquire({ taskId: 't4', model: 'tiny-model' }, h.record);
    const first = await h.route.endpoint(lease, h.record);
    if (!first) throw new Error('no endpoint');
    await h.crash(first.baseUrl);
    writeFileSync(h.hold, '');
    const controller = new AbortController();
    const waits = h.route.endpoint(lease, h.record, controller.signal).catch((e: unknown) => e);
    // Снятие — когда перезагрузка уже идёт (её `load` в журнале вызовов маршрутизатора).
    await h.reloadReached();
    expect(h.calls()).toEqual(['/models/load tiny-model', '/models/load tiny-model']);
    const started = Date.now();
    controller.abort();
    const got = await waits;
    expect(got).toBeInstanceOf(RouteAborted);
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(h.signals.at(-1)?.detail).toMatch(/failed: route acquire aborted during model load/);
  }, 60_000);

  it('two sessions share one slow reload: the second, aborted, leaves at once; the reload keeps going and the first gets the address', async () => {
    const h = harness('shared');
    const lease = await h.route.acquire({ taskId: 't7', model: 'tiny-model' }, h.record);
    const first = await h.route.endpoint(lease, h.record);
    if (!first) throw new Error('no endpoint');
    await h.crash(first.baseUrl);
    writeFileSync(h.hold, '');
    h.events.length = 0;
    const one = new AbortController();
    const two = new AbortController();
    const firstWaits = h.route.endpoint(lease, h.record, one.signal);
    // Первый начал перезагрузку и ждёт её; второй приходит после: иначе снятый второй мог бы
    // оказаться последним ждущим раньше, чем первый встал в очередь, и снять перезагрузку.
    await h.reloadReached();
    let secondSettled = false;
    const secondWaits = h.route
      .endpoint(lease, h.record, two.signal)
      .catch((e: unknown) => e)
      .finally(() => (secondSettled = true));
    // Срок на чтения второго до ожидания: живость процесса (таблица процессов Windows — до ~1 с) и
    // список; меньше — второй ещё не ждёт, и снятие ловит его до ожидания, а не в нём.
    await new Promise((done) => setTimeout(done, 3_000));
    // Второй ждёт ту же перезагрузку: адреса нет, второй загрузки нет (одно решение в журнале).
    expect(secondSettled).toBe(false);
    expect(h.calls()).toEqual(['/models/load tiny-model', '/models/load tiny-model']);
    const aborted = Date.now();
    two.abort();
    const second = await secondWaits;
    expect(second).toBeInstanceOf(RouteAborted);
    expect(Date.now() - aborted).toBeLessThan(500);
    // Перезагрузка первого не снята: убрана задержка — модель грузится, адрес и ответ 200.
    expect(h.signals.map((s) => s.detail)).toEqual([]);
    rmSync(h.hold);
    const got = await firstWaits;
    expect(got?.baseUrl).toBe(first.baseUrl);
    expect((await chat(first.baseUrl, 'tiny-model')).status).toBe(200);
    expect(h.events).toEqual(['decision:endpoint', 'signal:model-crashed']);
    expect(h.signals.at(-1)?.detail).toMatch(/reloaded on lease/);
    expect(h.calls()).toEqual(['/models/load tiny-model', '/models/load tiny-model']);
    await h.route.release(lease, h.record);
  }, 60_000);

  it('a session whose task is already cancelled never waits on the shared reload', async () => {
    const h = harness('pre-aborted');
    const lease = await h.route.acquire({ taskId: 't8', model: 'tiny-model' }, h.record);
    const first = await h.route.endpoint(lease, h.record);
    if (!first) throw new Error('no endpoint');
    await h.crash(first.baseUrl);
    writeFileSync(h.hold, '');
    const one = new AbortController();
    const firstWaits = h.route.endpoint(lease, h.record, one.signal).catch((e: unknown) => e);
    await h.reloadReached();
    const gone = new AbortController();
    gone.abort();
    const started = Date.now();
    expect(
      await h.route.endpoint(lease, h.record, gone.signal).catch((e: unknown) => e),
    ).toBeInstanceOf(RouteAborted);
    // Только чтения живости и списка (без них снятый сеанс назад не уходит), не срок загрузки 15 с.
    expect(Date.now() - started).toBeLessThan(2_000);
    // Последний ждущий ушёл — перезагрузка снимается: ни один сеанс её больше не ждёт.
    one.abort();
    expect(await firstWaits).toBeInstanceOf(RouteAborted);
    expect(h.signals.at(-1)?.detail).toMatch(/failed: route acquire aborted during model load/);
    await h.route.release(lease, h.record);
  }, 60_000);

  it('the second session’s list read times out while the reload runs → it waits for that reload and shares its outcome, never an address to a loading model', async () => {
    const h = harness('list-stall', { wireNameTimeoutMs: 300 });
    const lease = await h.route.acquire({ taskId: 't10', model: 'tiny-model' }, h.record);
    const first = await h.route.endpoint(lease, h.record);
    if (!first) throw new Error('no endpoint');
    await h.crash(first.baseUrl);
    writeFileSync(h.hold, '');
    const firstWaits = h.route.endpoint(lease, h.record).catch((e: unknown) => e);
    await h.reloadReached();
    expect(h.calls()).toEqual(['/models/load tiny-model', '/models/load tiny-model']);
    // Список повис (маршрутизатор занят загрузкой): чтение имени второго сеанса молчит 300 мс.
    writeFileSync(h.listHang, '');
    let secondSettled = false;
    const secondWaits = h.route
      .endpoint(lease, h.record)
      .catch((e: unknown) => e)
      .finally(() => (secondSettled = true));
    await new Promise((done) => setTimeout(done, 2_000));
    // До правки: адрес через ~300 мс — к модели, которая ещё `loading`.
    expect(secondSettled).toBe(false);
    rmSync(h.listHang);
    rmSync(h.hold);
    const [one, two] = await Promise.all([firstWaits, secondWaits]);
    // Опрос перезагрузки мог попасть под тот же повисший список (срок клиента 10 с): исход один на
    // двоих — отказ с причиной перезагрузки или один и тот же адрес.
    if (one instanceof RouteRefused) {
      expect(two).toBeInstanceOf(RouteRefused);
      expect((two as RouteRefused).reason).toBe(one.reason);
      expect(one.reason).toMatch(/; reload failed: /);
    } else {
      expect(two).toEqual(one);
      expect((await chat(first.baseUrl, 'tiny-model')).status).toBe(200);
    }
    expect(h.calls()).toEqual(['/models/load tiny-model', '/models/load tiny-model']);
    await h.route.release(lease, h.record);
  }, 60_000);

  it('a core restarted mid-reload finds the leased model `loading` with no reload of its own → waits for `loaded` (no second load), the address only then', async () => {
    const h = harness('restarted');
    const lease = await h.route.acquire({ taskId: 't11', model: 'tiny-model' }, h.record);
    const first = await h.route.endpoint(lease, h.record);
    if (!first) throw new Error('no endpoint');
    await h.crash(first.baseUrl);
    writeFileSync(h.hold, '');
    // Прежнее ядро начало перезагрузку (её `load` у маршрутизатора) — новое о ней не знает.
    const oldWaits = h.route.endpoint(lease, h.record).catch((e: unknown) => e);
    await h.reloadReached();
    expect((await createRouterClient(first.baseUrl).models())[0]?.state).toBe('loading');
    let settled = false;
    const after = h.restarted
      .endpoint(lease, h.record)
      .catch((e: unknown) => e)
      .finally(() => (settled = true));
    await new Promise((done) => setTimeout(done, 2_500));
    // До правки: адрес сразу — к модели `loading` (400 на первом ходу).
    expect(settled).toBe(false);
    rmSync(h.hold);
    const got = await after;
    expect(got).toMatchObject({ baseUrl: first.baseUrl });
    expect((await chat(first.baseUrl, 'tiny-model')).status).toBe(200);
    expect(await oldWaits).toMatchObject({ baseUrl: first.baseUrl });
    expect(h.calls()).toEqual(['/models/load tiny-model', '/models/load tiny-model']);
    await h.route.release(lease, h.record);
  }, 60_000);

  it('a leased model `loading` with no reload here that then fails → refused route_unavailable naming the wait, no address', async () => {
    const h = harness('restarted-fail');
    const lease = await h.route.acquire({ taskId: 't12', model: 'tiny-model' }, h.record);
    const first = await h.route.endpoint(lease, h.record);
    if (!first) throw new Error('no endpoint');
    await h.crash(first.baseUrl);
    writeFileSync(h.hold, '');
    writeFileSync(h.fail, '');
    const oldWaits = h.route.endpoint(lease, h.record).catch((e: unknown) => e);
    await h.reloadReached();
    let settled = false;
    const after = h.restarted
      .endpoint(lease, h.record)
      .catch((e: unknown) => e)
      .finally(() => (settled = true));
    // Срок на чтения живости (таблица процессов Windows — до ~1 с) и списка: новое ядро должно
    // застать модель `loading`, а не уже `failed`.
    await new Promise((done) => setTimeout(done, 2_500));
    expect(settled).toBe(false);
    rmSync(h.hold);
    const got = await after;
    expect(got).toBeInstanceOf(RouteRefused);
    expect(got).toMatchObject({ code: 'route_unavailable' });
    expect((got as RouteRefused).reason).toMatch(
      new RegExp(
        `^model tiny-model \\(tiny-model\\) was loading under live router .* with no reload of lease ${lease.leaseId} in this core; wait failed: router failed to load tiny-model \\(exit 3\\)$`,
      ),
    );
    expect(await oldWaits).toMatchObject({ code: 'route_unavailable' });
    rmSync(h.fail);
    await h.route.release(lease, h.record);
  }, 60_000);

  it('a leased model `loading` with no reload here whose load is cancelled (loading → unloaded, no failed) → the wait ends at once and the normal reload runs on the lease; never the full load timeout', async () => {
    const h = harness('restarted-unload');
    const lease = await h.route.acquire({ taskId: 't13', model: 'tiny-model' }, h.record);
    const first = await h.route.endpoint(lease, h.record);
    if (!first) throw new Error('no endpoint');
    await h.crash(first.baseUrl);
    writeFileSync(h.hold, '');
    // Перезагрузку начало ядро, упавшее посреди неё: загрузка у маршрутизатора идёт, ждущего нет.
    // (Живой ждущий своей загрузки увидел бы снятие сам — отказ «router dropped the load …».)
    expect((await control(first.baseUrl, '/models/load', 'tiny-model')).status).toBe(200);
    let settled = false;
    const after = h.restarted
      .endpoint(lease, h.record)
      .catch((e: unknown) => e)
      .finally(() => (settled = true));
    await new Promise((done) => setTimeout(done, 2_500));
    expect(settled).toBe(false);
    const decisionsBefore = h.decisions.length;
    // Загрузку сняли выгрузкой: строка `unloaded` без `failed`, загрузка больше не идёт.
    const unloaded = await fetch(`${first.baseUrl}/models/unload`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'tiny-model' }),
    });
    expect(unloaded.status).toBe(200);
    rmSync(h.hold);
    const cancelledAt = Date.now();
    const got = await after;
    // До правки: ожидание до срока загрузки (15 с) и отказ «… loaded not reached in 15000 ms».
    expect(Date.now() - cancelledAt).toBeLessThan(10_000);
    expect(got).toMatchObject({ baseUrl: first.baseUrl });
    expect((await chat(first.baseUrl, 'tiny-model')).status).toBe(200);
    // Перезагрузка — обычная, своим решением `reload` по строке `unloaded`.
    expect(h.decisions.slice(decisionsBefore)).toContainEqual(
      expect.objectContaining({
        class: 'endpoint',
        output: expect.objectContaining({ kind: 'reload', state: 'unloaded' }),
      }),
    );
    expect(h.calls()).toEqual([
      '/models/load tiny-model',
      '/models/load tiny-model',
      '/models/unload tiny-model',
      '/models/load tiny-model',
    ]);
    await h.route.release(lease, h.record);
  }, 60_000);

  it('a leased model `loading` with no reload here, unloaded while another model holds the memory → no reload (onlyLeased): the address comes as is, no new load', async () => {
    const h = harness('restarted-other', {}, { FAKE_EXTRA_MODEL: 'other-model' });
    const lease = await h.route.acquire({ taskId: 't14', model: 'tiny-model' }, h.record);
    const first = await h.route.endpoint(lease, h.record);
    if (!first) throw new Error('no endpoint');
    await h.crash(first.baseUrl);
    writeFileSync(h.hold, '');
    // Модель аренды `loading` у маршрутизатора, а своей перезагрузки у перезапущенного ядра нет.
    expect((await control(first.baseUrl, '/models/load', 'tiny-model')).status).toBe(200);
    let settled = false;
    const after = h.restarted
      .endpoint(lease, h.record)
      .catch((e: unknown) => e)
      .finally(() => (settled = true));
    await new Promise((done) => setTimeout(done, 1_500));
    expect(settled).toBe(false);
    // Память берёт другая модель (грузится), затем загрузку модели аренды снимают.
    expect((await control(first.baseUrl, '/models/load', 'other-model')).status).toBe(200);
    const decisionsBefore = h.decisions.length;
    expect((await control(first.baseUrl, '/models/unload', 'tiny-model')).status).toBe(200);
    const cancelledAt = Date.now();
    const got = await after;
    // Перезагрузка вытеснила бы чужую модель: её нет, адрес как есть — отказ назовёт маршрутизатор.
    expect(Date.now() - cancelledAt).toBeLessThan(10_000);
    expect(got).toMatchObject({ baseUrl: first.baseUrl });
    expect(
      h.decisions
        .slice(decisionsBefore)
        .filter((d) => (d.output as { kind?: string } | undefined)?.kind === 'reload'),
    ).toEqual([]);
    expect(h.calls()).toEqual([
      '/models/load tiny-model',
      '/models/load tiny-model',
      '/models/load other-model',
      '/models/unload tiny-model',
    ]);
    expect((await control(first.baseUrl, '/models/unload', 'other-model')).status).toBe(200);
    rmSync(h.hold);
    expectNoLeaks((await h.route.release(lease, h.record)).leaks);
  }, 60_000);

  it('the panel hold view (wireName false) never reloads: the address comes as before, no second load', async () => {
    const h = harness('hold');
    const lease = await h.route.acquire({ taskId: 't5', model: 'tiny-model' }, h.record);
    const first = await h.route.endpoint(lease, h.record);
    if (!first) throw new Error('no endpoint');
    await h.crash(first.baseUrl);
    h.events.length = 0;
    const viewed = await h.holdView.endpoint(lease, h.record);
    expect(viewed?.baseUrl).toBe(first.baseUrl);
    expect(h.events).toEqual([]);
    expect(h.calls()).toEqual(['/models/load tiny-model']);
    await h.route.release(lease, h.record);
  }, 60_000);

  it('unload of the crashed model: 400 «model is not running» is proven by /models; any other 400 stays unproven', async () => {
    const h = harness('unload');
    const lease = await h.route.acquire({ taskId: 't6', model: 'tiny-model' }, h.record);
    const first = await h.route.endpoint(lease, h.record);
    if (!first) throw new Error('no endpoint');
    await h.crash(first.baseUrl);
    // Другой отказ 400 того же маршрутизатора (имя не из пресета) — не доказательство выгрузки.
    await expect(createRouterClient(first.baseUrl).unload('nope', 1_000)).rejects.toThrow(
      /^router \/models\/unload: HTTP 400 .*model nope not found/,
    );
    h.events.length = 0;
    const outcome = await h.route.release(lease, h.record);
    expectNoLeaks(outcome.leaks);
    expect(h.events[0]).toBe(
      'verified:model-load:server lists no loaded model (1 listed; unload answered 400 «model is not running»)',
    );
  }, 60_000);

  /**
   * Первая загрузка аренды (не перезагрузка): `loading` → `unloaded` без `failed` — загрузку сняли,
   * ждать срок загрузки нечего; строка `unloaded` сразу после `/models/load` (список ещё не сменился)
   * — не снятие, загрузка ждётся дальше.
   */
  describe('first load of a lease (not a reload): a dropped load ends at once, a lagging list does not', () => {
    it('a first load that goes loading → unloaded (not failed) ends at once: acquire fails naming the dropped load, never the load timeout; the slot is free after it', async () => {
      const h = harness('first-load-dropped');
      writeFileSync(h.hold, '');
      let settledAt = 0;
      const taking = h.route
        .acquire({ taskId: 't20', model: 'tiny-model' }, h.record)
        .catch((e: unknown) => e)
        .finally(() => (settledAt = Date.now()));
      let origin: string | undefined;
      for (let i = 0; i < 400 && !(origin && h.calls().length > 0); i += 1) {
        origin = leaseOrigin(h.workRoot);
        await new Promise((done) => setTimeout(done, 25));
      }
      if (!origin) throw new Error('no lease server');
      await new Promise((done) => setTimeout(done, 600));
      expect(settledAt).toBe(0);
      expect((await control(origin, '/models/unload', 'tiny-model')).status).toBe(200);
      const droppedAt = Date.now();
      const got = await taking;
      // До правки: ожидание до срока загрузки (15 с) и «… loaded not reached in 15000 ms».
      expect(settledAt - droppedAt).toBeLessThan(10_000);
      expect(got).toBeInstanceOf(Error);
      expect((got as Error).message).toBe(
        'router dropped the load of tiny-model (loading → unloaded, not failed)',
      );
      // Освобождение половины аренды — обычное: без утечек, слот свободен для следующей.
      expect(h.events.filter((e) => e.startsWith('leak:'))).toEqual([]);
      rmSync(h.hold);
      const next = await h.route.acquire({ taskId: 't21', model: 'tiny-model' }, h.record);
      expectNoLeaks((await h.route.release(next, h.record)).leaks);
    }, 60_000);

    it('the list still reads `unloaded` for a few polls right after /models/load → the load is waited on and reaches loaded, no second load', async () => {
      const h = harness('first-load-lag', { loadTimeoutMs: 15_000 }, { FAKE_LOAD_LAG_POLLS: '3' });
      const lease = await h.route.acquire({ taskId: 't22', model: 'tiny-model' }, h.record);
      const got = await h.route.endpoint(lease, h.record);
      if (!got) throw new Error('no endpoint');
      expect((await chat(got.baseUrl, 'tiny-model')).status).toBe(200);
      expect(h.calls()).toEqual(['/models/load tiny-model']);
      expectNoLeaks((await h.route.release(lease, h.record)).leaks);
    }, 60_000);
  });
});
