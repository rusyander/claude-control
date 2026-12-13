import type { JournalLine } from '@agentdeck/contracts/core/journal';
import { describe, expect, it } from 'vitest';
import type { AdapterEvent } from '../../adapters/index.ts';
import { seedSession, SEED_HUMAN_POLICY } from '../../conductor/model-tools/__fixtures__/seed.ts';
import { raiseHumanPoint } from '../../conductor/human/raise.ts';
import { openFresh } from '../../journal/__fixtures__/journal-harness.ts';
import { readJournalLines } from '../../journal/read-lines.ts';
import type { LiveTask } from '../../journal/resume.ts';
import { createClock, type ClockSource } from '../../platform/clock.ts';
import {
  createLivenessProbe,
  fakeProcessTable,
  type FakeProcessTable,
} from '../../platform/process-identity.ts';
import type { ProcessRow } from '../../platform/process-table.ts';
import {
  createActivityBook,
  spokenInJournal,
  type ActivityBook,
  type ToolClassOf,
} from './activity.ts';
import { attachObserver } from './attach.ts';
import { createStallWatch, type StallWatch, type StallWatchDeps } from './stall.ts';

/**
 * Тишина сессии (этап 8, F9, P18, P56) на настоящем журнале и настоящем наблюдателе
 * (`attachObserver` с реестром и каталогом ядра): кран активности ведёт книгу по событиям потока,
 * тик пишет `silent`, один `deadline` + `session.probe` на эпизод тишины, мёртвый хост — снятие
 * дерева и `host-dead` → lost. Подделаны только таблица процессов ОС (её строки задаёт тест) и
 * монотонное время (число, которое тест двигает); проба жизни — настоящая `createLivenessProbe`.
 */

const MIN = 60_000;
const HOST = process.pid;

interface Rig {
  task: LiveTask;
  sessionId: string;
  stepId: string;
  book: ActivityBook;
  watch: StallWatch;
  table: FakeProcessTable;
  stops: string[];
  /** Состояние сессии в журнале в миг снятия дерева. */
  stopSaw: string[];
  notes: string[];
  at: { t: number };
  ev(event: AdapterEvent, inHistory?: boolean): void;
  lines(): JournalLine[];
}

function hostRow(cpuMs: number | null, extra: Partial<ProcessRow> = {}): ProcessRow {
  return { pid: HOST, ppid: 1, start: `start-${HOST}`, startMs: 1, cpuMs, ...extra };
}

async function rig(
  opts: {
    toolP95?: Record<string, number>;
    classOf?: ToolClassOf;
    permitPending?: (sessionId: string) => boolean;
    stopThrows?: boolean;
    now?: () => number;
    echoesBrief?: (adapterId: string) => boolean;
    options?: StallWatchDeps['options'];
    /** Что случается с сессией, пока её дерево снимается (сама кончилась и т. п.). */
    duringStop?: (task: LiveTask, sessionId: string) => void;
  } = {},
): Promise<Rig> {
  const { task } = await openFresh();
  const at = { t: 0 };
  const now = opts.now ?? (() => at.t);
  const notes: string[] = [];
  const note = (event: string) => notes.push(event);
  const book = createActivityBook({
    now,
    note,
    ...(opts.classOf ? { classOf: opts.classOf } : {}),
  });
  const table = fakeProcessTable([
    hostRow(500),
    { ...hostRow(200), pid: HOST + 100000, ppid: HOST },
  ]);
  const stops: string[] = [];
  const stopSaw: string[] = [];
  const watch = createStallWatch({
    activity: book,
    now,
    probe: createLivenessProbe(table, 0, now),
    ...(opts.toolP95 ? { toolP95: () => opts.toolP95! } : {}),
    ...(opts.permitPending ? { permitPending: opts.permitPending } : {}),
    ...(opts.echoesBrief ? { echoesBrief: opts.echoesBrief } : {}),
    stop: async (_t, sessionId) => {
      stops.push(sessionId);
      stopSaw.push(task.state.sessions[sessionId]?.state ?? '-');
      opts.duringStop?.(task, sessionId);
      if (opts.stopThrows) throw new Error('tree stop failed');
    },
    note,
    options: { stallDefaultMs: 10 * MIN, ...opts.options },
  });
  // Наблюдатель — до сессии: сессия рождена при этом ядре, как у шага, запущенного после загрузки.
  // Открытая при прикреплении сессия — перезапуск (`restart` ниже).
  watch.attach(task);
  const s = seedSession(task, { stepKind: 'work' });
  book.touch(s.sessionId);
  attachObserver(task, { ctx: { windowOf: () => null, now }, note });
  const binding = {
    taskId: task.taskId,
    sessionId: s.sessionId,
    stepId: s.stepId,
    unitId: s.unitId,
    stepKind: 'work',
  };
  return {
    task,
    ...s,
    book,
    watch,
    table,
    stops,
    stopSaw,
    notes,
    at,
    ev: (event, inHistory = false) => book.tap.onEvent(task, binding, event, { inHistory }),
    lines: () => readJournalLines(task.dir, task.taskId).lines,
  };
}

const TURN: AdapterEvent = { type: 'turn.started', attribution: 'a', origin: 'sequence' };
const TURN_END: AdapterEvent = {
  type: 'turn.ended',
  attribution: 'a',
  origin: 'sequence',
  isError: false,
  numTurns: 1,
  text: '',
};
const call = (id: string, name = 'Bash'): AdapterEvent => ({
  type: 'tool.requested',
  toolUseId: id,
  name,
  input: {},
  cliInitiated: false,
});
const result = (id: string): AdapterEvent => ({
  type: 'tool.result',
  toolUseId: id,
  isError: false,
  cliInitiated: false,
});

/** Переходы сессии `event:from→to` по порядку. */
function moves(r: Rig): string[] {
  return r
    .lines()
    .filter((l) => l.kind === 'session.transition' && l.sessionId === r.sessionId)
    .map((l) => {
      const d = (l as JournalLine<'session.transition'>).data;
      return `${d.event}:${d.from}→${d.to}`;
    });
}

const probes = (r: Rig) =>
  r.lines().filter((l) => l.kind === 'session.probe') as JournalLine<'session.probe'>[];
const stallSignals = (r: Rig) =>
  r
    .lines()
    .filter(
      (l) => l.kind === 'signal' && (l as JournalLine<'signal'>).data.signal === 'stall',
    ) as JournalLine<'signal'>[];

async function at(r: Rig, t: number): Promise<void> {
  r.at.t = t;
  await r.watch.tick();
}

describe('stage 8 stall wiring: silent, one probe per quiet episode, lost on a dead host (F9, P18)', () => {
  it('stage 8 stall alive: silent after 60 s of a turn in flight, one deadline + session.probe past the threshold, stall shown through the real observer, step keeps running, nothing stopped', async () => {
    const r = await rig();
    r.ev(TURN);
    await at(r, MIN - 1);
    expect(moves(r)).toEqual(['spawned:starting→live']);
    await at(r, MIN);
    expect(moves(r)).toEqual(['spawned:starting→live', 'silent:live→quiet']);
    await at(r, 10 * MIN - 1);
    expect(probes(r)).toEqual([]);
    await at(r, 10 * MIN);
    expect(moves(r).slice(2)).toEqual(['deadline:quiet→quiet']);
    const [probe] = probes(r);
    expect(probe?.stepId).toBe(r.stepId);
    expect(probe?.data).toMatchObject({
      sessionId: r.sessionId,
      verdict: 'alive',
      cpuDeltaMs: 0,
      quietMs: 10 * MIN,
      thresholdMs: 10 * MIN,
      toolClass: 'model',
    });
    expect(probe?.data.reason).toMatch(/host pid \d+; threshold: no learned p95; cpu = /);
    const [signal] = stallSignals(r);
    expect(signal?.data).toMatchObject({ severity: 'warn', action: 'show', subject: r.sessionId });
    expect(signal?.data.detail).toContain('host alive, CPU flat; shown, not stopped');
    expect(r.task.state.steps[r.stepId]?.state).toBe('running');
    expect(r.task.state.sessions[r.sessionId]?.state).toBe('quiet');
    expect(r.stops).toEqual([]);
    // Тот же эпизод тишины второй пробы не даёт.
    await at(r, 30 * MIN);
    expect(probes(r)).toHaveLength(1);
    expect(r.notes).toEqual([]);
  });

  it('stage 8 stall CPU moving: the tree CPU grew during the quiet window, the probe says moving and still stops nothing; a live event returns the session to live and opens a new episode', async () => {
    const r = await rig();
    r.ev(TURN);
    await at(r, MIN);
    r.table.set([hostRow(2_500), { ...hostRow(700), pid: HOST + 100000, ppid: HOST }]);
    await at(r, 10 * MIN);
    expect(probes(r)[0]?.data.cpuDeltaMs).toBe(2_500);
    expect(stallSignals(r)[0]?.data.detail).toContain('CPU moving (+2500 ms)');
    r.ev(call('t1'));
    expect(moves(r).slice(-1)).toEqual(['output:quiet→live']);
    // Второе живое событие уже не переход: live → live не пишется.
    r.ev(result('t1'));
    expect(moves(r).filter((m) => m.startsWith('output'))).toHaveLength(1);
    await at(r, 11 * MIN);
    expect(moves(r).slice(-1)).toEqual(['silent:live→quiet']);
    await at(r, 20 * MIN);
    expect(probes(r)).toHaveLength(2);
    expect(r.stops).toEqual([]);
  });

  it('stage 8 stall dead host: probe dead, the tree is stopped and the session written host-dead → lost even when the stop throws', async () => {
    const r = await rig({ stopThrows: true });
    r.ev(TURN);
    await at(r, MIN);
    r.table.set([]);
    await at(r, 10 * MIN);
    expect(probes(r)[0]?.data).toMatchObject({ verdict: 'dead', cpuDeltaMs: null });
    expect(r.stops).toEqual([r.sessionId]);
    expect(moves(r).slice(-2)).toEqual(['deadline:quiet→quiet', 'host-dead:quiet→lost']);
    expect(r.task.state.sessions[r.sessionId]?.state).toBe('lost');
    expect(stallSignals(r)[0]?.data.detail).toContain('host dead: session lost');
    expect(r.notes).toEqual(['observer.stall.stop-failed']);
  });

  it('stage 8 stall liveness unknown: the process table is unreadable, the probe says unknown with the reason and nothing is stopped or lost', async () => {
    const r = await rig();
    r.ev(TURN);
    await at(r, MIN);
    r.table.fail('ps exited 1');
    await at(r, 10 * MIN);
    expect(probes(r)[0]?.data).toMatchObject({ verdict: 'unknown', cpuDeltaMs: null });
    expect(r.stops).toEqual([]);
    expect(r.task.state.sessions[r.sessionId]?.state).toBe('quiet');
  });

  it('stage 8 stall threshold from learned p95: a pending exec call waits p95 x3 before the probe, the probe names the class and the learned basis', async () => {
    const classOf: ToolClassOf = (_t, _b, c) => {
      if (c.tool === 'Broken') throw new Error('no mapping');
      return c.tool === 'Bash' ? 'exec' : 'read';
    };
    const r = await rig({ toolP95: { exec: 5 * MIN, read: 1_000 }, classOf });
    r.ev(TURN);
    r.ev(call('t1'));
    // Фоновый вызов самого CLI ход не держит: его класс порог не меняет.
    r.ev({ ...call('bg', 'Read'), cliInitiated: true } as AdapterEvent);
    expect([...r.book.get(r.sessionId)!.pending.entries()]).toEqual([['t1', 'exec']]);
    await at(r, MIN);
    await at(r, 15 * MIN - 1);
    expect(probes(r)).toEqual([]);
    await at(r, 15 * MIN);
    expect(probes(r)[0]?.data).toMatchObject({ toolClass: 'exec', thresholdMs: 15 * MIN });
    expect(probes(r)[0]?.data.reason).toContain('threshold: learned p95 x3, floor 2 min');
    // Классификатор бросил — вызов идёт общим классом, сбой назван.
    r.ev(call('t2', 'Broken'));
    expect(r.book.get(r.sessionId)!.pending.get('t2')).toBe('tool');
    expect(r.notes).toEqual(['observer.activity.class-failed']);
  });

  it('stage 8 stall starting deadline: a session still starting 60 s after attach is stopped as a tree and written deadline starting → ended', async () => {
    const r = await rig();
    const s2 = r.task.append({
      kind: 'session.started',
      actor: 'core',
      stepId: r.stepId,
      sessionId: '01920000-0000-7000-8000-0000000d0001',
      data: {
        ...(r.lines().find((l) => l.kind === 'session.started')!
          .data as JournalLine<'session.started'>['data']),
        sessionId: '01920000-0000-7000-8000-0000000d0001',
      },
    });
    await at(r, 0);
    await at(r, MIN - 1);
    expect(r.stops).toEqual([]);
    await at(r, MIN);
    expect(r.stops).toEqual([s2.sessionId]);
    expect(r.task.state.sessions[s2.sessionId!]?.state).toBe('ended');
    const last = r
      .lines()
      .filter((l) => l.kind === 'session.transition')
      .at(-1) as JournalLine<'session.transition'>;
    expect(last.data).toMatchObject({ event: 'deadline', from: 'starting', to: 'ended' });
  });

  it('stage 8 stall mute CLI: a brief went to the session of a CLI WITHOUT an echo and it never said a word — our turn is in flight, so silent, one probe and the stall signal follow; never mute-start', async () => {
    const r = await rig();
    briefTo(r);
    await at(r, MIN - 1);
    expect(moves(r)).toEqual(['spawned:starting→live']);
    await at(r, MIN);
    expect(moves(r)).toEqual(['spawned:starting→live', 'silent:live→quiet']);
    await at(r, 10 * MIN);
    expect(probes(r)[0]?.data).toMatchObject({ verdict: 'alive', toolClass: 'model' });
    expect(stallSignals(r)[0]?.data.subject).toBe(r.sessionId);
    // Первое слово CLI — разговор пошёл: дальше тишину считает его ход, как обычно.
    r.ev(TURN);
    r.ev(TURN_END);
    expect(moves(r).slice(-1)).toEqual(['output:quiet→live']);
    await at(r, 40 * MIN);
    expect(moves(r).slice(-1)).toEqual(['output:quiet→live']);
    expect(r.stops).toEqual([]);
  });
});

/** Вводная ушла в сессию (`brief.sent`): CLI её получил, если прочёл. */
function briefTo(r: Rig): void {
  r.task.append({
    kind: 'brief.sent',
    actor: 'core',
    data: {
      sessionId: r.sessionId,
      form: 'brief',
      sections: [{ id: 'task', sha256: 'a'.repeat(64), bytes: 10 }],
    },
  });
}

/**
 * «Ядро №2» над тем же журналом: новая книга и новый сторож (их память пуста), сессия уже открыта,
 * поток к шагу ещё не прикреплён (прикрепление идёт позже, в открытии шага исполнителем).
 */
function restart(
  r: Rig,
  echoesBrief: (adapterId: string) => boolean,
): { book: ActivityBook; stops: string[]; at(t: number): Promise<void> } {
  const now = () => r.at.t;
  const book = createActivityBook({ now });
  const stops: string[] = [];
  const watch = createStallWatch({
    activity: book,
    now,
    probe: createLivenessProbe(r.table, 0, now),
    echoesBrief,
    stop: async (_t, sessionId) => void stops.push(sessionId),
    note: (event) => void r.notes.push(event),
    options: { stallDefaultMs: 10 * MIN },
  });
  watch.attach(r.task);
  return {
    book,
    stops,
    at: async (t) => {
      r.at.t = t;
      await watch.tick();
    },
  };
}

describe('stage 8 mute start: an echoing CLI silent after the brief is a failed start (F9)', () => {
  const echoes = (id: string): boolean => id === 'claude';

  it('stage 8 mute start: the brief went to an echoing CLI and it never said a word for 60 s — the tree is stopped FIRST, then mute-start live → ended, one note; no silent, no probe, nothing more later', async () => {
    const r = await rig({ echoesBrief: echoes });
    briefTo(r);
    await at(r, 0);
    await at(r, MIN - 1);
    expect(moves(r)).toEqual(['spawned:starting→live']);
    expect(r.stops).toEqual([]);
    await at(r, MIN);
    expect(moves(r)).toEqual(['spawned:starting→live', 'mute-start:live→ended']);
    expect(r.stops).toEqual([r.sessionId]);
    // Дерево снято, пока журнал ещё звал сессию живой: строка — после снятия.
    expect(r.stopSaw).toEqual(['live']);
    expect(r.task.state.sessions[r.sessionId]?.state).toBe('ended');
    expect(r.notes).toEqual(['observer.mute-start']);
    expect(probes(r)).toEqual([]);
    await at(r, 30 * MIN);
    expect(moves(r)).toHaveLength(2);
    expect(r.stops).toHaveLength(1);
  });

  it('stage 8 mute start: the 60 s run from the first tick that sees the brief, not from attach — a brief sent 5 min after attach ends the session at 6 min', async () => {
    const r = await rig({ echoesBrief: echoes });
    await at(r, 5 * MIN);
    briefTo(r);
    await at(r, 5 * MIN + 1);
    await at(r, 6 * MIN);
    expect(moves(r)).toEqual(['spawned:starting→live']);
    await at(r, 6 * MIN + 1);
    expect(moves(r)).toEqual(['spawned:starting→live', 'mute-start:live→ended']);
  });

  it('stage 8 mute start: a tree stop that throws is noted and the line is still written — the loop closes the pump by it', async () => {
    const r = await rig({ echoesBrief: echoes, stopThrows: true });
    briefTo(r);
    await at(r, 0);
    await at(r, MIN);
    expect(moves(r).slice(-1)).toEqual(['mute-start:live→ended']);
    expect(r.notes).toEqual(['observer.stall.stop-failed', 'observer.mute-start']);
  });

  it('stage 8 mute start near-miss: the CLI echoed the brief (any event) — the session spoke, so the quiet afterwards is silence (silent, probe, stall shown), never a failed start', async () => {
    const r = await rig({ echoesBrief: echoes });
    briefTo(r);
    await at(r, 0);
    r.ev(TURN);
    await at(r, MIN);
    expect(moves(r)).toEqual(['spawned:starting→live', 'silent:live→quiet']);
    await at(r, 11 * MIN);
    expect(stallSignals(r)).toHaveLength(1);
    expect(moves(r)).not.toContain('mute-start:live→ended');
    expect(r.stops).toEqual([]);
  });

  it('stage 8 mute start alive: an echoing CLI whose start hooks run (cli.alive) is never a failed start — the voice is not a word: no output, the quiet clock keeps running from attach, silence goes the silent path (silent at 60 s, probe, stall shown), the tree stays', async () => {
    const r = await rig({ echoesBrief: echoes });
    briefTo(r);
    await at(r, 0);
    r.at.t = 10_000;
    r.ev({ type: 'cli.alive' });
    const entry = r.book.get(r.sessionId)!;
    expect(entry.alive).toBe(true);
    expect(entry.spoke).toBe(false);
    expect(entry.lastAt).toBe(0);
    await at(r, MIN);
    expect(moves(r)).toEqual(['spawned:starting→live', 'silent:live→quiet']);
    // В тишине голос жизни выводом не считается: строки output (quiet → live) нет.
    r.ev({ type: 'cli.alive' });
    await at(r, 11 * MIN);
    expect(moves(r)).toEqual([
      'spawned:starting→live',
      'silent:live→quiet',
      'deadline:quiet→quiet',
    ]);
    expect(stallSignals(r)).toHaveLength(1);
    expect(r.stops).toEqual([]);
    expect(r.notes).not.toContain('observer.mute-start');
  });

  it('D4 mute start after hooks: every hook_started got its hook_response and no echo came — mute-start is judged muteStartMs after the later of the brief and the last hook end; the mute window holds off silent', async () => {
    const r = await rig({ echoesBrief: echoes });
    briefTo(r);
    await at(r, 0);
    r.at.t = 1_000;
    r.ev({ type: 'cli.alive', hook: 'started' });
    r.ev({ type: 'cli.alive', hook: 'started' });
    r.at.t = 5_000;
    r.ev({ type: 'cli.alive', hook: 'ended' });
    await at(r, 5_000);
    r.at.t = 10_000;
    r.ev({ type: 'cli.alive', hook: 'ended' });
    const entry = r.book.get(r.sessionId)!;
    expect(entry.spoke).toBe(false);
    expect(entry.lastAt).toBe(0);
    await at(r, MIN);
    expect(moves(r)).toEqual(['spawned:starting→live']);
    await at(r, 10_000 + MIN - 1);
    expect(moves(r)).toEqual(['spawned:starting→live']);
    expect(r.stops).toEqual([]);
    await at(r, 10_000 + MIN);
    expect(moves(r)).toEqual(['spawned:starting→live', 'mute-start:live→ended']);
    expect(r.stops).toEqual([r.sessionId]);
    expect(r.notes).toEqual(['observer.mute-start']);
  });

  it('D4 mute start after hooks, the order of the live run: hooks started and ended BEFORE the brief, the brief never echoed — mute-start muteStartMs after the first tick that sees the brief', async () => {
    const r = await rig({ echoesBrief: echoes });
    r.at.t = 1_000;
    r.ev({ type: 'cli.alive', hook: 'started' });
    r.at.t = 2_000;
    r.ev({ type: 'cli.alive', hook: 'ended' });
    await at(r, 17_000);
    briefTo(r);
    await at(r, 17_000);
    await at(r, 17_000 + MIN - 1);
    expect(moves(r)).toEqual(['spawned:starting→live']);
    await at(r, 17_000 + MIN);
    expect(moves(r)).toEqual(['spawned:starting→live', 'mute-start:live→ended']);
  });

  it('D4 mute start near-miss: a hook still running (hook_started without its hook_response) keeps voiding mute-start — silence goes the silent path, the tree stays', async () => {
    const r = await rig({ echoesBrief: echoes });
    briefTo(r);
    await at(r, 0);
    r.at.t = 1_000;
    r.ev({ type: 'cli.alive', hook: 'started' });
    r.ev({ type: 'cli.alive', hook: 'started' });
    r.ev({ type: 'cli.alive', hook: 'ended' });
    await at(r, MIN);
    expect(moves(r)).toEqual(['spawned:starting→live', 'silent:live→quiet']);
    await at(r, 11 * MIN);
    expect(moves(r)).not.toContain('mute-start:live→ended');
    expect(r.stops).toEqual([]);
  });

  it('D4 mute start near-miss: a second hook starts after the first one finished — hooks run again, mute-start stays void while it runs', async () => {
    const r = await rig({ echoesBrief: echoes });
    briefTo(r);
    await at(r, 0);
    r.at.t = 1_000;
    r.ev({ type: 'cli.alive', hook: 'started' });
    r.at.t = 2_000;
    r.ev({ type: 'cli.alive', hook: 'ended' });
    r.at.t = 3_000;
    r.ev({ type: 'cli.alive', hook: 'started' });
    await at(r, MIN);
    expect(moves(r)).toEqual(['spawned:starting→live', 'silent:live→quiet']);
    await at(r, 11 * MIN);
    expect(moves(r)).not.toContain('mute-start:live→ended');
    expect(r.stops).toEqual([]);
  });

  it('D4 mute start: a hook_response without its hook_started keeps the open count at 0 and still ends the hooks — the window is counted from it', async () => {
    const r = await rig({ echoesBrief: echoes });
    briefTo(r);
    await at(r, 0);
    r.at.t = 10_000;
    r.ev({ type: 'cli.alive', hook: 'ended' });
    expect(r.book.get(r.sessionId)!.hooksOpen).toBe(0);
    await at(r, 10_000 + MIN - 1);
    expect(moves(r)).toEqual(['spawned:starting→live']);
    await at(r, 10_000 + MIN);
    expect(moves(r)).toEqual(['spawned:starting→live', 'mute-start:live→ended']);
  });

  it('D4 mute start: hook lines replayed from history belong to the previous core — they are no voice of life of this session and move no mute-start window', async () => {
    const r = await rig({ echoesBrief: echoes });
    briefTo(r);
    await at(r, 0);
    r.at.t = 1_000;
    r.ev({ type: 'cli.alive', hook: 'started' }, true);
    r.at.t = 30_000;
    r.ev({ type: 'cli.alive', hook: 'ended' }, true);
    const entry = r.book.get(r.sessionId)!;
    expect(entry.alive).toBe(false);
    expect(entry.hooksEndedAt).toBeUndefined();
    await at(r, MIN);
    expect(moves(r)).toEqual(['spawned:starting→live', 'mute-start:live→ended']);
  });

  it('D4 mute start near-miss: the CLI echoes the brief right after its hooks end — it spoke, no mute-start ever', async () => {
    const r = await rig({ echoesBrief: echoes });
    briefTo(r);
    await at(r, 0);
    r.at.t = 1_000;
    r.ev({ type: 'cli.alive', hook: 'started' });
    r.at.t = 8_000;
    r.ev({ type: 'cli.alive', hook: 'ended' });
    r.ev(TURN);
    await at(r, 8_000 + MIN);
    expect(moves(r)).not.toContain('mute-start:live→ended');
    expect(r.stops).toEqual([]);
  });

  it('D4 mute start from quiet: start hooks outlast silentAfterMs, so the unspoken session went silent → quiet while they ran; every hook answered and no echo came — mute-start quiet → ended muteStartMs after the last hook end, tree first, one note, no probe', async () => {
    const r = await rig({ echoesBrief: echoes });
    briefTo(r);
    await at(r, 0);
    r.at.t = 1_000;
    r.ev({ type: 'cli.alive', hook: 'started' });
    await at(r, MIN);
    expect(moves(r)).toEqual(['spawned:starting→live', 'silent:live→quiet']);
    r.at.t = 2 * MIN;
    r.ev({ type: 'cli.alive', hook: 'ended' });
    await at(r, 3 * MIN - 1);
    expect(moves(r)).toEqual(['spawned:starting→live', 'silent:live→quiet']);
    expect(r.stops).toEqual([]);
    await at(r, 3 * MIN);
    expect(moves(r)).toEqual([
      'spawned:starting→live',
      'silent:live→quiet',
      'mute-start:quiet→ended',
    ]);
    expect(r.stops).toEqual([r.sessionId]);
    expect(r.stopSaw).toEqual(['quiet']);
    expect(r.notes).toEqual(['observer.mute-start']);
    expect(probes(r)).toEqual([]);
    await at(r, 30 * MIN);
    expect(moves(r)).toHaveLength(3);
  });

  it('D4 mute start from quiet, the race of the booted run: the killed CLI reports its exit (an error event) while the tree is being stopped — the book flips quiet → live, the line is still written from the state the session is in now (live → ended), never lost', async () => {
    const box: { r?: Rig } = {};
    const r = await rig({
      echoesBrief: echoes,
      duringStop: () => box.r!.ev({ type: 'error', code: 'exited', detail: 'code 1' }),
    });
    box.r = r;
    briefTo(r);
    await at(r, 0);
    r.at.t = 1_000;
    r.ev({ type: 'cli.alive', hook: 'started' });
    await at(r, MIN);
    r.at.t = 2 * MIN;
    r.ev({ type: 'cli.alive', hook: 'ended' });
    await at(r, 3 * MIN);
    expect(moves(r)).toEqual([
      'spawned:starting→live',
      'silent:live→quiet',
      'output:quiet→live',
      'mute-start:live→ended',
    ]);
    expect(r.stopSaw).toEqual(['quiet']);
    expect(r.task.state.sessions[r.sessionId]?.state).toBe('ended');
    expect(r.notes).toEqual(['observer.mute-start']);
  });

  it('D4 mute start from quiet near-miss: the CLI spoke once (a turn, then silence) — its quiet is silence of a talking session: the probe at the threshold, never mute-start', async () => {
    const r = await rig({ echoesBrief: echoes });
    briefTo(r);
    await at(r, 0);
    r.at.t = 1_000;
    r.ev({ type: 'cli.alive', hook: 'started' });
    r.at.t = 2_000;
    r.ev({ type: 'cli.alive', hook: 'ended' });
    r.ev(TURN);
    await at(r, 2_000 + MIN);
    expect(moves(r)).toEqual(['spawned:starting→live', 'silent:live→quiet']);
    await at(r, 15 * MIN);
    expect(moves(r)).toEqual([
      'spawned:starting→live',
      'silent:live→quiet',
      'deadline:quiet→quiet',
    ]);
    expect(r.stops).toEqual([]);
  });

  it('stage 8 mute start: history replayed when the stream is attached counts as the word — a brief, then only history events, 60 s → silence of a talking session, never a failed start', async () => {
    const r = await rig({ echoesBrief: echoes });
    briefTo(r);
    r.ev(TURN, true);
    await at(r, 0);
    await at(r, MIN);
    expect(moves(r)).toEqual(['spawned:starting→live', 'silent:live→quiet']);
    expect(r.stops).toEqual([]);
  });

  it('stage 8 mute start race: the session ends on its own while its tree is being stopped — no mute-start after its exited, nothing rejected', async () => {
    const r = await rig({
      echoesBrief: echoes,
      duringStop: (task, sessionId) =>
        task.append({
          kind: 'session.transition',
          actor: 'core',
          sessionId,
          stepId: task.state.sessions[sessionId]?.stepId,
          data: { sessionId, event: 'exited', from: 'live', to: 'ended' },
        }),
    });
    briefTo(r);
    await at(r, 0);
    await at(r, MIN);
    expect(r.stops).toEqual([r.sessionId]);
    expect(moves(r)).toEqual(['spawned:starting→live', 'exited:live→ended']);
    expect(r.notes).toEqual([]);
  });

  it('stage 8 mute start restart: a session whose CLI spoke before the core restart (a journal fact) keeps living under the new core while its stream is not yet reattached — the word is seeded from the journal: no mute-start, no tree stop, no silent without a turn of ours', async () => {
    const r = await rig({ echoesBrief: echoes });
    briefTo(r);
    r.task.append({
      kind: 'turn.cli-initiated',
      actor: 'core',
      sessionId: r.sessionId,
      stepId: r.stepId,
      data: { sessionId: r.sessionId, cause: 'notification' },
    });
    const next = restart(r, echoes);
    expect(next.book.get(r.sessionId)?.spoke).toBe(true);
    for (const t of [0, MIN, 5 * MIN, 30 * MIN]) await next.at(t);
    expect(moves(r)).toEqual(['spawned:starting→live']);
    expect(next.stops).toEqual([]);
  });

  it('stage 8 mute start restart: a restored session that never spoke (its brief came from the previous core) is never mute-start — its quiet goes the silent path: silent, probe, stall shown, the tree stays', async () => {
    const r = await rig({ echoesBrief: echoes });
    briefTo(r);
    const next = restart(r, echoes);
    expect(next.book.get(r.sessionId)?.spoke).toBe(false);
    await next.at(0);
    await next.at(MIN);
    expect(moves(r)).toEqual(['spawned:starting→live', 'silent:live→quiet']);
    await next.at(11 * MIN);
    expect(probes(r)).toHaveLength(1);
    expect(stallSignals(r)).toHaveLength(1);
    expect(moves(r)).not.toContain('mute-start:live→ended');
    expect(next.stops).toEqual([]);
  });

  it('stage 8 mute start: only lines written on the CLI word count as its word in the journal — brief, silent and probe lines of a mute CLI do not', () => {
    const l = (kind: string, data: Record<string, unknown>, sessionId?: string) =>
      ({ kind, data, ...(sessionId ? { sessionId } : {}) }) as unknown as JournalLine;
    const spoken = spokenInJournal([
      l('brief.sent', { sessionId: 'a' }),
      l('session.transition', { sessionId: 'b', event: 'silent' }, 'b'),
      l('session.probe', { sessionId: 'b' }, 'b'),
      l('session.transition', { sessionId: 'c', event: 'output' }, 'c'),
      l('tool.event', { sessionId: 'd' }, 'd'),
      l('turn.cli-initiated', { sessionId: 'e', cause: 'notification' }),
      l('turn.usage', {}, 'f'),
    ]);
    expect([...spoken].sort()).toEqual(['c', 'd', 'e', 'f']);
  });

  it('stage 8 mute start near-miss: no brief sent, or a permission question pending outside the stream — the mute CLI is not judged', async () => {
    const r = await rig({ echoesBrief: echoes });
    await at(r, 0);
    await at(r, 30 * MIN);
    expect(moves(r)).toEqual(['spawned:starting→live']);
    const pending = await rig({ echoesBrief: echoes, permitPending: () => true });
    briefTo(pending);
    await at(pending, 0);
    await at(pending, 30 * MIN);
    expect(moves(pending)).toEqual(['spawned:starting→live']);
    expect(pending.stops).toEqual([]);
  });
});

describe('stage 8 stall near-misses: quiet that is not a stall (F9, F13)', () => {
  it('stage 8 stall near-miss: no turn in flight (turn ended, or never started) never goes silent', async () => {
    const r = await rig();
    await at(r, 5 * MIN);
    r.ev(TURN);
    r.ev(TURN_END);
    await at(r, 30 * MIN);
    expect(moves(r)).toEqual(['spawned:starting→live']);
    expect(probes(r)).toEqual([]);
  });

  it('stage 8 stall near-miss: a permission question in the stream (permit.request last) keeps the session live', async () => {
    const r = await rig();
    r.ev(TURN);
    r.ev({ type: 'permit.request', requestId: 'p1', raw: {} });
    await at(r, 30 * MIN);
    expect(moves(r)).toEqual(['spawned:starting→live']);
    // Вопрос через сервер права (вне потока) — тоже не тишина, пока ядро его не решило.
    let pending = true;
    const out = await rig({ permitPending: () => pending });
    out.ev(TURN);
    out.ev(call('t1'));
    await at(out, 30 * MIN);
    expect(moves(out)).toEqual(['spawned:starting→live']);
    pending = false;
    await at(out, 30 * MIN + 1);
    expect(moves(out).slice(-1)).toEqual(['silent:live→quiet']);
  });

  it('stage 11 stall near-miss: agent/bg lifecycle rows after a permission question do not answer it; only turn progress does', async () => {
    const r = await rig();
    r.ev(TURN);
    r.ev({ type: 'permit.request', requestId: 'p1', raw: {} });
    r.ev({
      type: 'bg.started',
      itemId: 'b1',
      cliTaskId: 'b1',
      toolUseId: 'tu_bg',
      parentToolUseId: null,
      kind: 'background-shell',
      excerpt: 'npm run dev',
    });
    r.ev({ type: 'bg.ended', itemId: 'b1', how: 'exit', exitCode: 0 });
    r.ev({
      type: 'agent.ended',
      cliTaskId: 'a1',
      toolUseId: 'tu_agent',
      how: 'completed',
      usage: null,
      summary: null,
    });
    await at(r, 30 * MIN);
    expect(moves(r)).toEqual(['spawned:starting→live']);
    // Ответ пришёл: поток пошёл дальше (текст хода) — ожидания права больше нет, тишина считается.
    r.ev({ type: 'text.delta', text: 'ok' });
    await at(r, 32 * MIN);
    expect(moves(r).slice(-1)).toEqual(['silent:live→quiet']);
  });

  it('stage 8 stall near-miss: an open human question on the step is waiting for a human, not silence', async () => {
    const r = await rig();
    r.ev(TURN);
    const asked = raiseHumanPoint(
      r.task,
      {
        source: 'blocker',
        stepId: r.stepId,
        sessionId: r.sessionId,
        action: { kind: 'merge', target: 'x' },
        point: null,
        dedupe: null,
        question: 'merge?',
        options: ['yes', 'no'],
        recommendation: 'no',
        blocking: true,
      },
      { policy: SEED_HUMAN_POLICY },
    );
    expect(asked.kind).toBe('asked');
    await at(r, 30 * MIN);
    expect(moves(r)).toEqual(['spawned:starting→live']);
    expect(probes(r)).toEqual([]);
  });

  it('stage 8 stall near-miss: an event that lands while the batched probe is reading the process table cancels the planned silent', async () => {
    const r = await rig();
    r.ev(TURN);
    const real = createLivenessProbe(r.table, 0, () => r.at.t);
    const racing = createStallWatch({
      activity: r.book,
      now: () => r.at.t,
      probe: {
        ...real,
        snapshot: () => {
          r.at.t += 1;
          r.ev(call('mid-probe'));
          return real.snapshot();
        },
      },
      stop: async () => {},
      note: () => {},
    });
    racing.attach(r.task);
    r.at.t = MIN;
    await racing.tick();
    expect(moves(r)).toEqual(['spawned:starting→live']);
  });

  it('stage 8 stall near-miss: replayed history events rebuild the turn but do not refresh activity; counting starts at attach, so no stall on boot', async () => {
    const r = await rig();
    r.at.t = 50 * MIN;
    r.ev(TURN, true);
    r.ev(call('old'), true);
    // Книга знала сессию с прикрепления (t = 0): история её не освежила.
    expect(r.book.get(r.sessionId)?.lastAt).toBe(0);
    expect(r.book.get(r.sessionId)?.turn).toBe(true);
    const fresh = await rig();
    fresh.at.t = 0;
    fresh.ev(TURN);
    await at(fresh, 59_000);
    expect(moves(fresh)).toEqual(['spawned:starting→live']);
  });
});

describe('stage 8 stall P56: active monotonic time, never wall clock or suspended time', () => {
  it('stage 8 stall P56: a 30-min machine suspend and a ±2 h wall shift give no deadline; the probe comes only after 10 active minutes', async () => {
    const src = { wall: 1_700_000_000_000, mono: 1_000 };
    const source: ClockSource = { wall: () => src.wall, mono: () => src.mono };
    const clock = createClock(source);
    const r = await rig({ now: () => clock.activeMono() });
    const step = (ms: number) => {
      for (let i = 0; i < ms / 1_000; i += 1) {
        src.mono += 1_000;
        src.wall += 1_000;
        clock.tick();
      }
    };
    r.ev(TURN);
    step(MIN);
    await r.watch.tick();
    expect(moves(r).slice(-1)).toEqual(['silent:live→quiet']);
    // Сон машины на Windows: монотонные шли, цикл стоял — один разрыв тика.
    src.mono += 30 * MIN;
    src.wall += 30 * MIN;
    expect(clock.tick()?.suspendedMs).toBeGreaterThan(29 * MIN);
    await r.watch.tick();
    // Сдвиг стенных часов на ±2 ч (Linux/macOS сон или ручная правка) — активное время не видит.
    src.wall += 2 * 60 * MIN;
    clock.tick();
    src.wall -= 4 * 60 * MIN;
    clock.tick();
    await r.watch.tick();
    expect(probes(r)).toEqual([]);
    // Тик-разрыв сна сам засчитан одной секундой работы (TICK_MS): 61 + 1 + 538 = 600 с активных.
    step(9 * MIN - 2_000);
    await r.watch.tick();
    expect(probes(r)).toEqual([]);
    step(1_000);
    await r.watch.tick();
    expect(probes(r)).toHaveLength(1);
    expect(probes(r)[0]?.data.quietMs).toBe(10 * MIN);
  });
});
