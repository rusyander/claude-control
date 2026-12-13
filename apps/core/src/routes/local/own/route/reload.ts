import type { AbortLike, RouteLease, RouteRecorder } from '@agentdeck/contracts/core/routes';
import { RouteAborted, RouteRefused } from '../../../lease.ts';
import type { AwaitedLoad, RouterModel } from '../client.ts';
import { serverRef } from '../lease-state.ts';
import type { RunningRouter } from '../server.ts';

/**
 * Модель аренды упала под живым маршрутизатором (прогон P11 13.11, сборка 11583: CUDA illegal
 * memory access убил раннера, маршрутизатор остался). Аренда берётся раз на задачу, поэтому без
 * перезагрузки каждый следующий сеанс получал адрес к мёртвой модели — 400 «model is not loaded»,
 * а шаг — «no-outcome». Перезагрузка — на ТОЙ ЖЕ аренде и слоте (сервер тот же, второй загрузки
 * слота нет), в сроке загрузки маршрута, со снятием задачи. Решение пишется ДО загрузки, сигнал —
 * с исходом. Не загрузилась — отказ среды `route_unavailable`: адреса к мёртвой модели нет.
 */

/** Модели у маршрутизатора больше нет: упала (`failed`) или выгружена не арендой (`unloaded`). */
export function isGone(row: RouterModel | undefined): row is RouterModel {
  return row?.state === 'failed' || row?.state === 'unloaded';
}

/**
 * Только аренда одной модели: перезагрузка не вытесняет чужую. Слот держит одну модель
 * (`--models-max 1`), и другая `loaded`/`loading` в списке значит, что память уже не наша.
 */
export function onlyLeased(list: readonly RouterModel[], wire: string): boolean {
  return list.every(
    (item) => item.id === wire || (item.state !== 'loaded' && item.state !== 'loading'),
  );
}

export interface ReloadInput {
  router: RunningRouter;
  lease: RouteLease;
  /** Имя модели запроса (аренды); имя у маршрутизатора — `row.id`. */
  asked: string;
  row: RouterModel;
  record: RouteRecorder;
  timeoutMs: number;
  signal?: AbortLike;
}

export async function reloadGone(input: ReloadInput): Promise<void> {
  const { router, lease, asked, row, record, timeoutMs, signal } = input;
  const server = serverRef(router.identity, router.origin);
  const exit = row.exitCode === undefined ? '' : ` (exit ${row.exitCode})`;
  const crash = `${row.id} ${row.state}${exit} under live router ${server}`;
  await record.decision({
    class: 'endpoint',
    // Прочитано до решения: сервер жив по личности, порт отвечает, список назвал модель ушедшей.
    facts: [
      { readClass: 'process.alive', kind: 'value' },
      { readClass: 'route.availability', kind: 'value' },
    ],
    numbers: {
      timeoutMs,
      pid: router.identity.pid,
      ...(row.exitCode === undefined ? {} : { exitCode: row.exitCode }),
    },
    reasons: [
      `model crashed: ${crash}`,
      `reload on lease ${lease.leaseId} (same server and slot) before the address is given`,
    ],
    output: {
      kind: 'reload',
      model: asked,
      wire: row.id,
      state: row.state,
      ...(row.exitCode === undefined ? {} : { exitCode: row.exitCode }),
      leaseId: lease.leaseId,
    },
  });
  const started = Date.now();
  try {
    await router.client.load(asked, timeoutMs, signal);
  } catch (error) {
    const why = error instanceof Error ? error.message : String(error);
    await record.signal?.({
      signal: 'model-crashed',
      severity: 'warn',
      subject: asked,
      detail: `${crash}; reload on lease ${lease.leaseId} failed: ${why}`,
    });
    if (error instanceof RouteAborted) throw error;
    throw new RouteRefused(
      'route_unavailable',
      `model ${asked} crashed (${crash}); reload failed: ${why}`,
    );
  }
  await record.signal?.({
    signal: 'model-crashed',
    severity: 'warn',
    subject: asked,
    detail: `${crash}; reloaded on lease ${lease.leaseId} in ${Date.now() - started} ms`,
  });
}

/**
 * Модель аренды у маршрутизатора `loading`, а перезагрузки этого ядра по аренде нет: ядро упало
 * посреди перезагрузки (в журнале решение `reload` без сигнала исхода) или её ждущие ушли все, а
 * маршрутизатор грузит дальше. Адрес — только по `loaded`, в сроке загрузки, со снятием; новой
 * загрузки не просит. Не дождались — отказ среды `route_unavailable`, как у упавшей перезагрузки.
 * Загрузку сняли (`loading` → `unloaded`) — модель ушла: дальше обычная перезагрузка на аренде
 * (`reloadGone`, тот же срок и снятие) при тех же правилах — только когда память держит лишь она
 * (`onlyLeased`); иначе адрес как есть, отказ назовёт маршрутизатор (как у `reads.ts`).
 */
export async function awaitLoading(input: ReloadInput): Promise<void> {
  const { router, lease, asked, row, timeoutMs, signal } = input;
  let awaited: AwaitedLoad;
  try {
    awaited = await router.client.awaitLoaded(asked, timeoutMs, signal);
  } catch (error) {
    if (error instanceof RouteAborted) throw error;
    const why = error instanceof Error ? error.message : String(error);
    const server = serverRef(router.identity, router.origin);
    throw new RouteRefused(
      'route_unavailable',
      `model ${asked} (${row.id}) was loading under live router ${server} with no reload of lease ${lease.leaseId} in this core; wait failed: ${why}`,
    );
  }
  if (awaited.state === 'unloaded' && onlyLeased(awaited.list, awaited.row.id))
    await reloadGone({ ...input, row: awaited.row });
}
