import { afterEach, describe, expect, it } from 'vitest';
import type { BoardEntry } from '@agentdeck/contracts/core/board';
import type { ContourPolicy } from '../policy/resolve/resolve.types.ts';
import { fieldsDraft, startBoardStand, type BoardStand } from './__fixtures__/board-stand.ts';

/**
 * F-44 (этап 18, ревью): запускатель доски судит голову очереди с обязательным контуром, который
 * даёт загрузка (`contourNow`). Без порта суд смотрел окно вендорского маршрута, по которому
 * задача не пойдёт, и пускал задачу при лежащем шлюзе.
 */

const stands: BoardStand[] = [];
afterEach(async () => {
  for (const s of stands.splice(0)) await s.close();
});

const VENDOR = { adapter: 'claude', route: { kind: 'cli-login' as const, id: 'claude' } };

/** Контур — значением или чтением на каждый такт (как `contourNow` загрузки): тест меняет его между тактами. */
async function standWith(
  contour: ContourPolicy | (() => ContourPolicy | undefined) | undefined,
): Promise<BoardStand> {
  const b = await startBoardStand({
    contour: typeof contour === 'function' ? contour : () => contour,
  });
  stands.push(b);
  b.env.allowedRoutes = () => ({
    routes: [{ ...VENDOR, modelPattern: '*' }],
    level: 2,
  });
  return b;
}

const required = (gateway: ContourPolicy['gateway']): ContourPolicy => ({
  contourId: 'corp',
  mode: 'required',
  gateway,
});

const entryOf = (entries: readonly BoardEntry[], id: string): BoardEntry => {
  const found = entries.find((e) => e.entryId === id);
  if (!found) throw new Error(`no entry ${id}`);
  return found;
};

const refuse = (b: BoardStand, routeId: string): void => {
  const now = Date.now();
  b.s.windows.observe({
    routeId,
    limitKind: 'window',
    usedPct: 100,
    resetAt: now + 3_600_000,
    refusal: true,
    source: 'refusal',
    at: now,
  });
};

describe('board launcher judges the head under the required contour (F-44)', () => {
  it('the gateway is down: the entry waits with the contour reason, never starts', async () => {
    const b = await standWith(required('down'));
    const made = await b.entries('queue', [fieldsDraft(b.repo, 'Down')]);
    await b.settle();
    const held = entryOf((await b.board()).entries, made.body.created[0]!);
    expect(held.state).toBe('queued');
    expect(held.reason).toMatch(/contour corp/);
  });

  it('the vendor window is refused but the task goes through the gateway: it starts', async () => {
    const b = await standWith(required('up'));
    refuse(b, VENDOR.route.id);
    const made = await b.entries('queue', [fieldsDraft(b.repo, 'Via gateway')]);
    await b.settle();
    expect(entryOf((await b.board()).entries, made.body.created[0]!).state).toBe('started');
  });

  it('F-188: best-effort contour with the gateway down only prefers: the entry starts', async () => {
    const b = await standWith({ contourId: 'corp', mode: 'best-effort', gateway: 'down' });
    const made = await b.entries('queue', [fieldsDraft(b.repo, 'Best effort')]);
    await b.settle();
    expect(entryOf((await b.board()).entries, made.body.created[0]!).state).toBe('started');
  });

  it('F-188: no contour at all: the entry starts on the vendor route', async () => {
    const b = await standWith(undefined);
    const made = await b.entries('queue', [fieldsDraft(b.repo, 'No contour')]);
    await b.settle();
    expect(entryOf((await b.board()).entries, made.body.created[0]!).state).toBe('started');
  });

  it('F-188: the gateway comes back between two ticks: the entry held for it starts, the contour is read at every tick', async () => {
    let gateway: ContourPolicy['gateway'] = 'down';
    const b = await standWith(() => required(gateway));
    const made = await b.entries('queue', [fieldsDraft(b.repo, 'Comes back')]);
    await b.settle();
    expect(entryOf((await b.board()).entries, made.body.created[0]!).state).toBe('queued');
    gateway = 'up';
    await b.settle();
    expect(entryOf((await b.board()).entries, made.body.created[0]!).state).toBe('started');
  });
});
