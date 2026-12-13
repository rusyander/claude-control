import { resolve } from 'node:path';
import type {
  CheckEntry,
  CheckKey,
  CheckRegistry,
  CheckRequest,
  QueueLease,
  QueueTicket,
} from '@agentdeck/contracts/core/records';
import { currentOs, type OsKind } from '../../../platform/os-kind.ts';
import { covers } from '../../../verifier/key/index.ts';
import { quietBeat, quietly, sleep } from './helpers.ts';
import type { Held, ServiceState } from './request.types.ts';

/** Очередь: ожидание чужого прогона того же ключа (P68), аренда слота и её снятие. */

/** Единица, чей каталог содержит `cwd` (самый глубокий); корень репо — ни одна. */
function unitOfCwd(cwd: string, units: CheckRegistry['units']): string | undefined {
  const dir = cwd.split('\\').join('/');
  if (dir === '' || dir === '.') return undefined;
  let best: { name: string; depth: number } | undefined;
  for (const [name, def] of Object.entries(units))
    for (const p of def.paths)
      if (p !== '' && covers(p, `${dir}/`) && (!best || p.length > best.depth))
        best = { name, depth: p.length };
  return best?.name;
}

/**
 * След прогона в билете очереди (rr-l-01 e192c730): только у раннера тестов — он пишет каталоги
 * покрытия и кеши пакетов, второй раннер в тех же каталогах роняет первый. Пакетная единица — она
 * сама; весь репо — выбранные частичной командой пакеты, иначе единица каталога запуска, иначе вся
 * копия. Копия — путь целиком, на win32 без регистра (одна копия под двумя написаниями — одна).
 */
export function footprintOf(
  entry: CheckEntry,
  unit: string,
  copyDir: string,
  units: CheckRegistry['units'],
  platform: OsKind = currentOs(),
): QueueTicket['footprint'] {
  const runner =
    entry.class === 'test-runner' ||
    entry.filter !== undefined ||
    entry.report !== undefined ||
    entry.retry !== undefined;
  if (!runner) return undefined;
  const full = resolve(copyDir);
  const copy = platform === 'win32' ? full.toLowerCase() : full;
  if (unit !== '.') return { copy, units: [unit] };
  if (entry.selects && entry.selects.length > 0) return { copy, units: [...entry.selects] };
  const own = unitOfCwd(entry.cwd, units);
  return { copy, units: own === undefined ? 'all' : [own] };
}

/** Ждать чужой прогон того же ключа: освободился, вышел срок решения или бюджет ответа. */
export async function waitFlight(
  s: ServiceState,
  req: CheckRequest,
  key: CheckKey,
  deadlineMs: number,
  answerBy: number,
): Promise<'released' | 'timeout' | 'budget'> {
  const { deps, poll } = s;
  for (;;) {
    const hold = deps.queue.inflight(req.project, key);
    if ('value' in hold && hold.value === null) return 'released';
    const now = deps.now();
    if (now >= deadlineMs) return 'timeout';
    if (now >= answerBy) return 'budget';
    await sleep(poll);
  }
}

/**
 * Аренда слота: ждём выдачи, держим билет и ключ живыми. `gone` — очередь сняла билет;
 * `budget` — слот не выдан до срока ответа (мост MCP рвёт вызов): билет снят, ответ — `defer`.
 */
export async function lease(
  s: ServiceState,
  req: CheckRequest,
  key: CheckKey | null,
  checkRunId: string,
  answerBy: number,
  footprint?: QueueTicket['footprint'],
): Promise<{ lease: QueueLease } | { gone: string } | { budget: string }> {
  const { deps, poll } = s;
  const ticket = deps.queue.enqueue({
    class: req.class,
    project: req.project,
    taskId: req.taskId,
    key,
    ...(footprint ? { footprint } : {}),
  });
  let granted = false;
  try {
    for (;;) {
      const got = await deps.queue.acquire(ticket.ticketId);
      if ('granted' in got) {
        granted = true;
        return { lease: got.granted };
      }
      if ('gone' in got) return got;
      if (deps.now() >= answerBy) return { budget: await budgetReason(s, got, footprint) };
      quietBeat(() => deps.queue.beatTicket(ticket.ticketId));
      if (key) quietBeat(() => deps.queue.beatInflight(req.project, key, checkRunId));
      await sleep(poll);
    }
  } finally {
    // Билет живого держателя очередь не снимет никогда (F25): любой выход без аренды — бюджет,
    // снятие очередью, исключение — снимает его сам, иначе он занял бы место в очереди навсегда.
    if (!granted) quietly(() => deps.queue.withdraw(ticket.ticketId));
  }
}

/** Следы пересекаются: та же копия и `all` с любой стороны или общая единица (как в `queue/order.ts`). */
function overlap(
  a: NonNullable<QueueTicket['footprint']>,
  b: NonNullable<QueueTicket['footprint']>,
): boolean {
  if (a.copy !== b.copy) return false;
  if (a.units === 'all' || b.units === 'all') return true;
  const other = b.units;
  return a.units.some((u) => other.includes(u));
}

/**
 * Почему слот не выдан до срока ответа. Копия занята прогоном тестов — это не нехватка слотов, а чужой
 * прогон в тех же каталогах покрытия: модель получает, чей он и что просить снова после его конца
 * (иначе «no slot» читается как сбой и вызов повторяют вслепую). Держатель не назван — «another check».
 */
async function budgetReason(
  s: ServiceState,
  got: { waiting: string; detail: string },
  footprint: QueueTicket['footprint'],
): Promise<string> {
  const plain = `no slot within the answer budget: ${got.waiting} (${got.detail})`;
  if (got.waiting !== 'copy-busy' || !footprint) return plain;
  // Аренды без устаревших — по правилу выдачи (`order.ts` `staleOf`): держатель, который умер после
  // последнего прохода, не назван «идущей проверкой» (review 🔵4).
  const live = await s.deps.queue.liveLeases();
  const holders = new Set<string>();
  if ('value' in live)
    for (const l of live.value) {
      const f = l.ticket.footprint;
      if (f && overlap(footprint, f)) holders.add(s.running.get(l.leaseId) ?? 'another check');
    }
  const who = holders.size > 0 ? [...holders].join(', ') : 'another check';
  return `copy busy: ${who} ${holders.size > 1 ? 'are' : 'is'} running in this copy; ask again after it ends (${plain})`;
}

export function release(s: ServiceState, req: CheckRequest, held: Held): void {
  const { deps } = s;
  s.running.delete(held.lease.leaseId);
  quietly(() => deps.queue.release(held.lease.leaseId));
  if (held.key)
    quietly(() => deps.queue.releaseInflight(req.project, held.key as CheckKey, held.claimRunId));
}
