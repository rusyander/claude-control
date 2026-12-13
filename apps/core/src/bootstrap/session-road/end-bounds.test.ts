import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { CliAdapter, SessionHandle } from '../../adapters/index.ts';
import type { StopOutcome } from '../../adapters/launcher/launcher.types.ts';
import { seedSession } from '../../conductor/model-tools/__fixtures__/seed.ts';
import { bindingOf } from '../../conductor/model-tools/binding.ts';
import { createTaskRegistry } from '../../conductor/tasks.ts';
import { CREATED, deps, tempDir } from '../../journal/__fixtures__/journal-harness.ts';
import { layoutOf } from '../../platform/core-home.ts';
import { createSessionRuntime } from '../session-runtime.ts';
import type { ResourceReaders } from './resources.ts';
import { createSessionRoad, type RoadDeps } from './road.ts';

/**
 * Конец сеанса на дороге не ждёт без срока (dry11 rr-l-01, 01.12.2026): остановка вернула `lost`,
 * ничего не сняв, поток сессии без файла исхода не кончался, и `end` держал ход дирижёра 12 ч.
 * Дорога, журнал задачи и среда сессий — настоящие; подменены граница CLI (переходник, чья
 * остановка молчит или поток не кончается) и граница ОС (чтения процессов, портов, копий).
 */

const root = tempDir('road-end-bounds-');
const never = new Promise<never>(() => undefined);

const READERS: ResourceReaders = {
  worktrees: async () => ({ value: [] }),
  containers: async () => ({ value: [] }),
  listeners: async () => ({ value: [] }),
  sweep: async () => ({ value: [] }),
  taskLabelOf: async () => ({ value: null }),
};

function adapterWith(stop: () => Promise<StopOutcome>): CliAdapter {
  return {
    id: 'claude',
    // Поток живой сессии: событий нет, конца нет — как опрос stdout без файла исхода.
    events: async function* () {
      await never;
      yield* [];
    },
    stop,
    mapPermission: () => ({ action: 'other', target: '', tool: '', display: '' }),
  } as unknown as CliAdapter;
}

async function stand(name: string, stop: () => Promise<StopOutcome>) {
  const home = join(root, name);
  const registry = createTaskRegistry(join(home, 'tasks'), deps());
  const task = await registry.create(CREATED);
  const { sessionId } = seedSession(task, { stepKind: 'work' });
  const bound = bindingOf(task, sessionId);
  if (!('binding' in bound)) throw new Error(bound.reason);
  const notes: { event: string; data: Record<string, unknown> }[] = [];
  const sessions = createSessionRuntime();
  const road = createSessionRoad({
    layout: layoutOf(home),
    routes: { list: () => [], get: () => undefined },
    sessions,
    readers: READERS,
    // Свои записи конца сеанса; сводка ресурсов и прочее — мимо.
    note: (event: string, data: Record<string, unknown>) => {
      if (event.startsWith('session.end.')) notes.push({ event, data });
    },
    endBounds: { stopMs: 300, streamMs: 300 },
  } as unknown as RoadDeps);
  const session = road.attach({
    task,
    sessionId,
    adapter: adapterWith(stop),
    handle: {
      sessionId,
      dir: join(home, 'sessions', sessionId),
      host: { pid: 1, start: 'x' },
    } as unknown as SessionHandle,
    context: {} as never,
    cwd: join(home, 'copy'),
  });
  return { task, sessionId, binding: bound.binding, sessions, session, notes, registry };
}

describe('road session end under bounds (dry11 hang)', () => {
  it('stop that never answers → end resolves with lost + unproven stop, the session is ended in the journal and detached', async () => {
    const s = await stand('stop-silent', () => never);
    const ended = await s.session.end('soft');
    expect(ended.stop).toMatchObject({
      how: 'lost',
      residual: [],
      unknown: 'stop gave no outcome in 300 ms',
    });
    expect(s.notes.map((n) => n.event)).toEqual([
      'session.end.stop-timeout',
      'session.end.stream-open',
    ]);
    expect(s.notes[0]?.data).toMatchObject({ sessionId: s.sessionId, mode: 'soft', ms: 300 });
    expect(s.task.state.sessions[s.sessionId]?.state).toBe('ended');
    expect(s.sessions.permitDeps(s.task, s.binding)).toBeUndefined();
    s.registry.closeAll();
  }, 10_000);

  it('stop answers lost having stopped nothing and the stream never ends → end resolves after the stream bound, session ended and detached', async () => {
    const lost: StopOutcome = {
      how: 'lost',
      residual: [],
      reason: 'channel: no welcome from host',
    };
    const s = await stand('stream-open', async () => lost);
    const ended = await s.session.end('soft');
    expect(ended.stop).toEqual(lost);
    expect(s.notes).toEqual([
      {
        event: 'session.end.stream-open',
        data: { taskId: s.task.taskId, sessionId: s.sessionId, mode: 'soft', how: 'lost', ms: 300 },
      },
    ]);
    expect(s.task.state.sessions[s.sessionId]?.state).toBe('ended');
    expect(s.sessions.permitDeps(s.task, s.binding)).toBeUndefined();
    s.registry.closeAll();
  }, 10_000);
});
