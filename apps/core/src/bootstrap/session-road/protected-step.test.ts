import { spawnSync } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ActionKind, JournalLine } from '@agentdeck/contracts/core/journal';
import { describe, expect, it } from 'vitest';
import { claudeHumanWrites } from '../../adapters/claude/human-writes.ts';
import { seedSession } from '../../conductor/model-tools/__fixtures__/seed.ts';
import {
  deps,
  fakeClock,
  FIRST_ROUND,
  openFresh,
  SOLO_UNIT,
} from '../../journal/__fixtures__/journal-harness.ts';
import { TASK_FILES } from '../../journal/journal.types.ts';
import { readJournalLines } from '../../journal/read-lines.ts';
import type { LiveTask } from '../../journal/resume.ts';
import { newId } from '../../lib/ids/uuidv7.ts';
import { pathKey } from '../../platform/paths.ts';
import { composeUnit } from '../../publisher/compose/compose.ts';
import { ownerWorkOf, protectedAtEnd, protectedBefore } from './protected-step.ts';

/** Ожидание запоздавших строк без часов: те же 15 шагов, но мгновенно (`protectedAtEnd.humanGrace`). */
const INSTANT_GRACE = { totalMs: 15_000, pollMs: 1_000, sleep: async () => {} };

function git(cwd: string, ...args: string[]): void {
  const got = spawnSync(
    'git',
    ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'core.autocrlf=false', ...args],
    { cwd, encoding: 'utf8' },
  );
  if (got.status !== 0) throw new Error(`git ${args.join(' ')}: ${got.stderr}`);
}

/**
 * Чья работа соседняя копия за окно шага — только по журналу задачи-владельца (настоящие журналы
 * во временном доме задач): ядро начинало там `copy-create`/`copy-remove` за окно, или там шёл
 * сеанс владельца (`session.started.cwd`), пересекаясь с окном. Старое (до окна), чужие виды
 * действий и своя задача ничего не оправдывают.
 */

function act(task: LiveTask, kind: ActionKind, target: string): void {
  task.append({
    kind: 'action.started',
    actor: 'core',
    data: { actionId: newId(), kind, target, idempotencyHint: target },
  });
}

/** Сеанс владельца в `cwd`: шаг и единица — из `seedSession`, свой `session.started` с каталогом. */
function sessionIn(task: LiveTask, cwd: string): string {
  const { stepId } = seedSession(task, { stepKind: 'work' });
  const sessionId = newId();
  task.append({
    kind: 'session.started',
    actor: 'core',
    stepId,
    sessionId,
    data: {
      sessionId,
      stepId,
      adapter: 'claude',
      cliVersion: '1',
      route: { kind: 'stub', id: 'stub-1' },
      hops: [],
      credentialKind: 'none',
      modelAsked: 'model-a',
      modelServed: null,
      effort: null,
      hostPid: process.pid,
      hostStart: `start-${process.pid}`,
      cliPid: null,
      cliStart: null,
      cwd,
      argv: [],
      resumeOf: null,
      cacheAgeMs: null,
    },
  });
  task.append({
    kind: 'session.transition',
    actor: 'core',
    sessionId,
    data: { sessionId, event: 'spawned', from: 'starting', to: 'live' },
  });
  return sessionId;
}

function ended(task: LiveTask, sessionId: string): void {
  task.append({
    kind: 'session.transition',
    actor: 'core',
    sessionId,
    data: { sessionId, event: 'exited', from: 'live', to: 'ended' },
  });
}

describe('owner work of neighbour copies in the step window (real journals)', () => {
  /** Две задачи одного дома на общих часах журнала: окно шага — в тех же миллисекундах, что `at`. */
  async function home() {
    const clock = fakeClock();
    const d = deps({ clock });
    const self = await openFresh(undefined, d);
    const owner = await openFresh(self.root, d);
    const at = (name: string) => join(self.root, 'copies', name);
    const copies = pathKey(join(self.root, 'copies'));
    // `seedSession` заводит и свой сеанс в `/w` — он вне каталога копий и в сравнение не входит.
    const ours = (keys: readonly string[]) => keys.filter((k) => k.startsWith(copies));
    const now = () => clock.stamp().at;
    return { clock, self, owner, at, ours, now };
  }

  it('core copy actions and owner sessions overlapping the window count; older ones, other action kinds and the own task do not', async () => {
    const { clock, self, owner, at, ours, now } = await home();
    act(owner.task, 'copy-create', at('old-create'));
    ended(owner.task, sessionIn(owner.task, at('old-session')));
    sessionIn(owner.task, at('live-since-before'));
    const endsInside = sessionIn(owner.task, at('ends-inside'));
    clock.advance(10);
    const since = now();
    clock.advance(10);
    act(owner.task, 'copy-remove', at('removed'));
    act(owner.task, 'copy-create', at('recreated'));
    act(owner.task, 'push', at('pushed'));
    ended(owner.task, endsInside);
    sessionIn(owner.task, at('started-inside'));
    act(self.task, 'copy-remove', at('own-task'));
    sessionIn(self.task, at('own-session'));
    clock.advance(10);
    const until = now();

    const got = ownerWorkOf(self.root, self.taskId, since, until);
    const keys = (names: string[]) => names.map((n) => pathKey(at(n))).sort();
    expect(got.core).toEqual(keys(['removed', 'recreated']));
    expect(ours(got.session)).toEqual(keys(['live-since-before', 'ends-inside', 'started-inside']));
    self.task.close();
    owner.task.close();
  });

  it('an action before the window, an action and a session after it do not count; a missing tasks dir is empty', async () => {
    const { clock, self, owner, at, ours, now } = await home();
    act(owner.task, 'copy-remove', at('before'));
    clock.advance(10);
    const since = now();
    clock.advance(10);
    const until = now();
    clock.advance(10);
    sessionIn(owner.task, at('after'));
    act(owner.task, 'copy-create', at('after-create'));
    const got = ownerWorkOf(self.root, self.taskId, since, until);
    expect({ core: got.core, session: ours(got.session) }).toEqual({ core: [], session: [] });
    // Дом задач без каталога — пусто, а не крах конца шага.
    // Журнал своей задачи не прочитан — список разговоров ядра неизвестен (`null`), не пуст.
    expect(ownerWorkOf(join(self.root, 'missing'), self.taskId, since, until)).toEqual({
      core: [],
      session: [],
      conversations: null,
    });
    self.task.close();
    owner.task.close();
  });

  it('the session road end to end: the core removing a neighbour task copy during the step is no finding, held in memory or re-read from the core home; without the tasks dir it stays a stop', async () => {
    // Настоящий git: основная копия, своя копия шага, копия соседней задачи; журналы — на
    // настоящих часах, потому что начало окна пишет `protectedBefore` по `Date.now()`.
    const clock = { bootId: newId(), stamp: () => ({ at: Date.now(), mono: performance.now() }) };
    const d = deps({ clock });
    const fx = mkdtempSync(join(tmpdir(), 'agentdeck-owner-'));
    try {
      const main = join(fx, 'repo');
      const own = join(fx, 'own');
      const neighbour = join(fx, 'neighbour');
      mkdirSync(main);
      git(main, 'init', '-q', '-b', 'main');
      writeFileSync(join(main, 'README.md'), 'x\n');
      git(main, 'add', '.');
      git(main, 'commit', '-q', '-m', 'init');
      git(main, 'worktree', 'add', '-q', '-b', 'own', own);
      git(main, 'worktree', 'add', '-q', '-b', 'nb', neighbour);
      const tasks = join(fx, 'tasks');
      const self = await openFresh(tasks, d);
      const owner = await openFresh(tasks, d);
      const stateDir = join(fx, 'core-state');
      const { sessionId, stepId } = seedSession(self.task, { stepKind: 'work' });
      const layer = { dirs: [], credentials: [] };
      const held = await protectedBefore({
        task: self.task,
        sessionId,
        stateDir,
        stepId,
        cwd: own,
        layer,
        ownCopies: [],
      });
      act(owner.task, 'copy-remove', neighbour);
      git(main, 'worktree', 'remove', '--force', neighbour);
      const end = { task: self.task, sessionId, stateDir, cwd: own, ownCopies: [], liveCopies: [] };
      expect(await protectedAtEnd({ ...end, tasksDir: tasks, held })).toEqual({ value: [] });
      // Сессия, прикреплённая заново: снимок и начало окна — из дома ядра.
      expect(await protectedAtEnd({ ...end, tasksDir: tasks })).toEqual({ value: [] });
      const bare = await protectedAtEnd({ ...end, held });
      expect(bare).toMatchObject({
        value: [expect.objectContaining({ root: 'sibling-copy', change: 'removed' })],
      });
      self.task.close();
      owner.task.close();
    } finally {
      rmSync(fx, { recursive: true, force: true });
    }
  });

  it('the human editing their own layer during the step is no finding, proven by their transcript; the step’s own session or another core task writing it stays a stop', async () => {
    // Настоящий прогон этапа 13 (ts-s-01, 001f): параллельная сессия владельца правила
    // `skills/skill-map/SKILL.md`, и обе дочерние задачи XL встали на `protected-root`.
    const clock = { bootId: newId(), stamp: () => ({ at: Date.now(), mono: performance.now() }) };
    const d = deps({ clock });
    const fx = mkdtempSync(join(tmpdir(), 'agentdeck-human-'));
    try {
      const main = join(fx, 'repo');
      mkdirSync(main);
      git(main, 'init', '-q', '-b', 'main');
      writeFileSync(join(main, 'README.md'), 'x\n');
      git(main, 'add', '.');
      git(main, 'commit', '-q', '-m', 'init');
      const own = join(fx, 'own');
      git(main, 'worktree', 'add', '-q', '-b', 'own', own);
      const config = join(fx, 'cli-config');
      const skill = join(config, 'skills', 'skill-map', 'SKILL.md');
      mkdirSync(join(config, 'skills', 'skill-map'), { recursive: true });
      writeFileSync(skill, 'v1\n');
      const store = join(config, 'projects');
      mkdirSync(join(store, 'c--work-acme'), { recursive: true });
      const layer = { dirs: [join(config, 'skills')], credentials: [], transcripts: store };

      const tasks = join(fx, 'tasks');
      const self = await openFresh(tasks, d);
      const other = await openFresh(tasks, d);
      const stateDir = join(fx, 'core-state');
      const { sessionId, stepId } = seedSession(self.task, { stepKind: 'work' });
      const held = await protectedBefore({
        task: self.task,
        sessionId,
        stateDir,
        stepId,
        cwd: own,
        layer,
        ownCopies: [],
      });
      // Сеанс соседней задачи ядра идёт в окне шага (её журнал писался за окно).
      const otherSession = sessionIn(other.task, join(fx, 'elsewhere'));
      writeFileSync(skill, 'v2, edited by the human in another session\n');
      const later = new Date(Date.now() + 60_000);
      utimesSync(skill, later, later);
      /** Разговор `conversation` с вызовом Edit этого навыка и успешным результатом — сейчас. */
      const transcript = (conversation: string) => {
        const now = Date.now();
        const row = (type: string, content: unknown, at: number) =>
          JSON.stringify({
            type,
            sessionId: conversation,
            timestamp: new Date(at).toISOString(),
            message: { content },
          });
        writeFileSync(
          join(store, 'c--work-acme', `${conversation}.jsonl`),
          `${row('assistant', [{ type: 'tool_use', id: 'u1', name: 'Edit', input: { file_path: skill } }], now)}\n${row('user', [{ type: 'tool_result', tool_use_id: 'u1', content: 'ok' }], now + 1)}\n`,
        );
      };
      const end = {
        task: self.task,
        sessionId,
        stateDir,
        cwd: own,
        ownCopies: [],
        liveCopies: [],
        tasksDir: tasks,
        // Недоказанная находка слоя ждала бы запоздавшие строки (15 × 1 с); тут строки не опаздывают.
        humanGrace: INSTANT_GRACE,
      };
      const stop = { value: [expect.objectContaining({ root: 'config-dir', change: 'mtime' })] };

      // Сам шаг (его разговор = сеанс ядра) и сеанс соседней задачи ядра — не человек.
      transcript(sessionId);
      expect(await protectedAtEnd({ ...end, humanWrites: claudeHumanWrites, held })).toMatchObject(
        stop,
      );
      transcript(otherSession);
      expect(await protectedAtEnd({ ...end, humanWrites: claudeHumanWrites, held })).toMatchObject(
        stop,
      );
      // Сеанс шага, чей `session.started` до журнала не дошёл (запись отвергнута, cli-x7-001):
      // его разговор исключён по id сеанса шага, а не по журналу.
      const unjournaled = newId();
      transcript(unjournaled);
      expect(
        await protectedAtEnd({
          ...end,
          sessionId: unjournaled,
          humanWrites: claudeHumanWrites,
          held,
        }),
      ).toMatchObject(stop);
      // Разговор человека: правка доказана — находки нет, и в памяти, и со снимком из дома ядра.
      transcript('42b2d7cf-462b-423b-9f17-24f00a341bf8');
      expect(await protectedAtEnd({ ...end, humanWrites: claudeHumanWrites, held })).toEqual({
        value: [],
      });
      expect(await protectedAtEnd({ ...end, humanWrites: claudeHumanWrites })).toEqual({
        value: [],
      });
      // Без поиска по разговорам (переходник его не знает) — прежняя остановка.
      expect(await protectedAtEnd({ ...end, held })).toMatchObject(stop);
      self.task.close();
      other.task.close();
    } finally {
      rmSync(fx, { recursive: true, force: true });
    }
  });

  /**
   * Прогон скаута 23.11 (ts-l-04): человек правил навык слоя в последние секунды шага, а строка
   * `tool_result` его разговора легла на диск уже после поиска на конце шага. Настоящий git, навык
   * с правкой за окно, хранилище разговоров; `sleep` — счётчик, который в нужный миг дописывает строки.
   */
  async function lateHuman(
    body: (f: {
      end: Parameters<typeof protectedAtEnd>[0];
      store: string;
      sessionId: string;
      sleeps: () => number;
      /** Разговор `conversation` дописывается вызовом Edit навыка в миг `at` и успешным результатом в `resultAt` (умолчание — `at`). */
      append: (conversation: string, at: number, resultAt?: number) => void;
      /** Ожидание, которое на каждом сне зовёт `onSleep(номер)`. */
      grace: (onSleep: (n: number) => Promise<void> | void) => {
        totalMs: number;
        pollMs: number;
        sleep: (ms: number) => Promise<void>;
      };
      stops: () => number;
    }) => Promise<void>,
  ): Promise<void> {
    const clock = { bootId: newId(), stamp: () => ({ at: Date.now(), mono: performance.now() }) };
    const d = deps({ clock });
    const fx = mkdtempSync(join(tmpdir(), 'agentdeck-late-human-'));
    try {
      const main = join(fx, 'repo');
      mkdirSync(main);
      git(main, 'init', '-q', '-b', 'main');
      writeFileSync(join(main, 'README.md'), 'x\n');
      git(main, 'add', '.');
      git(main, 'commit', '-q', '-m', 'init');
      const own = join(fx, 'own');
      git(main, 'worktree', 'add', '-q', '-b', 'own', own);
      const config = join(fx, 'cli-config');
      const skill = join(config, 'skills', 'skill-map', 'SKILL.md');
      mkdirSync(join(config, 'skills', 'skill-map'), { recursive: true });
      writeFileSync(skill, 'v1\n');
      const store = join(config, 'projects');
      mkdirSync(join(store, 'c--work-acme'), { recursive: true });
      const layer = { dirs: [join(config, 'skills')], credentials: [], transcripts: store };
      const tasks = join(fx, 'tasks');
      const self = await openFresh(tasks, d);
      const stateDir = join(fx, 'core-state');
      const { sessionId, stepId } = seedSession(self.task, { stepKind: 'work' });
      const held = await protectedBefore({
        task: self.task,
        sessionId,
        stateDir,
        stepId,
        cwd: own,
        layer,
        ownCopies: [],
      });
      writeFileSync(skill, 'v2, edited by the human in the last seconds of the step\n');
      const later = new Date(Date.now() + 60_000);
      utimesSync(skill, later, later);
      const append = (conversation: string, at: number, resultAt: number = at): void => {
        const row = (type: string, content: unknown, stamp: number) =>
          JSON.stringify({
            type,
            sessionId: conversation,
            timestamp: new Date(stamp).toISOString(),
            message: { content },
          });
        appendFileSync(
          join(store, 'c--work-acme', `${conversation}.jsonl`),
          `${row('assistant', [{ type: 'tool_use', id: 'u1', name: 'Edit', input: { file_path: skill } }], at)}\n${row('user', [{ type: 'tool_result', tool_use_id: 'u1', content: 'ok' }], resultAt)}\n`,
        );
      };
      let sleeps = 0;
      const grace = (onSleep: (n: number) => Promise<void> | void) => ({
        totalMs: 15_000,
        pollMs: 1_000,
        sleep: async () => {
          sleeps += 1;
          await onSleep(sleeps);
        },
      });
      const stops = () =>
        readJournalLines(self.task.dir, self.task.taskId).lines.filter(
          (l) =>
            l.kind === 'signal' && (l as JournalLine<'signal'>).data.signal === 'protected-root',
        ).length;
      const end = {
        task: self.task,
        sessionId,
        stateDir,
        cwd: own,
        ownCopies: [],
        liveCopies: [],
        tasksDir: tasks,
        humanWrites: claudeHumanWrites,
        held,
      };
      await body({ end, store, sessionId, sleeps: () => sleeps, append, grace, stops });
      self.task.close();
    } finally {
      rmSync(fx, { recursive: true, force: true });
    }
  }
  const HUMAN = '42b2d7cf-462b-423b-9f17-24f00a341bf8';
  const stopped = { value: [expect.objectContaining({ root: 'config-dir', change: 'mtime' })] };

  it('A: the human’s row that reaches disk during the grace wait excuses the edit: no stop, no signal, the wait ends at the row', async () => {
    await lateHuman(async (f) => {
      const wroteAt = Date.now();
      const humanGrace = f.grace((n) => {
        if (n === 2) f.append(HUMAN, wroteAt);
      });
      expect(await protectedAtEnd({ ...f.end, humanGrace })).toEqual({ value: [] });
      expect(f.sleeps()).toBe(2);
      expect(f.stops()).toBe(0);
    });
  });

  it('B: a row stamped after the first scan is a write after the step end: it excuses nothing, the wait runs to its limit, one stop', async () => {
    await lateHuman(async (f) => {
      const humanGrace = f.grace(async (n) => {
        if (n !== 2) return;
        await new Promise((resolve) => setTimeout(resolve, 20));
        f.append(HUMAN, Date.now());
      });
      expect(await protectedAtEnd({ ...f.end, humanGrace })).toMatchObject(stopped);
      expect(f.sleeps()).toBe(15);
      expect(f.stops()).toBe(1);
    });
  });

  it('C: the step’s own session rows that reach disk during the wait stay excluded: stop after the full wait', async () => {
    await lateHuman(async (f) => {
      const wroteAt = Date.now();
      const humanGrace = f.grace((n) => {
        if (n === 2) f.append(f.sessionId, wroteAt);
      });
      expect(await protectedAtEnd({ ...f.end, humanGrace })).toMatchObject(stopped);
      expect(f.sleeps()).toBe(15);
      expect(f.stops()).toBe(1);
    });
  });

  it('D: no store of the human’s conversations: nothing to wait for, stop at once', async () => {
    await lateHuman(async (f) => {
      rmSync(f.store, { recursive: true, force: true });
      const humanGrace = f.grace(() => {});
      expect(await protectedAtEnd({ ...f.end, humanGrace })).toMatchObject(stopped);
      expect(f.sleeps()).toBe(0);
      expect(f.stops()).toBe(1);
    });
  });

  it('E: the human’s Edit started before the first search whose result is stamped a second after it (the tool stamps the result at its end) excuses the edit after the wait; a result stamped past the settle, or an Edit started after the first search, does not', async () => {
    // Прогон be-m-02: Edit начат в 14,23 с, результат 15,27 с, первый поиск — около 14,5 с.
    await lateHuman(async (f) => {
      const wroteAt = Date.now();
      const humanGrace = f.grace((n) => {
        if (n === 2) f.append(HUMAN, wroteAt, Date.now() + 1000);
      });
      expect(await protectedAtEnd({ ...f.end, humanGrace })).toEqual({ value: [] });
      expect(f.sleeps()).toBe(2);
      expect(f.stops()).toBe(0);
    });
    await lateHuman(async (f) => {
      const wroteAt = Date.now();
      const humanGrace = f.grace((n) => {
        if (n === 2) f.append(HUMAN, wroteAt, Date.now() + 60_000);
      });
      expect(await protectedAtEnd({ ...f.end, humanGrace })).toMatchObject(stopped);
      expect(f.sleeps()).toBe(15);
      expect(f.stops()).toBe(1);
    });
    await lateHuman(async (f) => {
      const humanGrace = f.grace(async (n) => {
        if (n !== 2) return;
        await new Promise((resolve) => setTimeout(resolve, 20));
        const startedAfter = Date.now();
        f.append(HUMAN, startedAfter, startedAfter + 1000);
      });
      expect(await protectedAtEnd({ ...f.end, humanGrace })).toMatchObject(stopped);
      expect(f.sleeps()).toBe(15);
      expect(f.stops()).toBe(1);
    });
  });

  it('F: the wait is bounded by the clock, not only by the count of polls: slow sleeps end it after the total, one stop', async () => {
    await lateHuman(async (f) => {
      let sleeps = 0;
      const humanGrace = {
        totalMs: 300,
        pollMs: 10,
        sleep: () => {
          sleeps += 1;
          return new Promise<void>((resolve) => setTimeout(resolve, 100));
        },
      };
      expect(await protectedAtEnd({ ...f.end, humanGrace })).toMatchObject(stopped);
      // Только по счёту шагов было бы 30 сонов (около 3 с), по часам — 3–4.
      expect(sleeps).toBeGreaterThanOrEqual(2);
      expect(sleeps).toBeLessThanOrEqual(5);
      expect(f.stops()).toBe(1);
    });
  });

  it('a journal not written since the window opened is not read: its in-window lines excuse nothing', async () => {
    const { clock, self, owner, at, now } = await home();
    const since = now();
    act(owner.task, 'copy-remove', at('inside'));
    const until = now();
    expect(ownerWorkOf(self.root, self.taskId, since, until).core).toEqual([pathKey(at('inside'))]);
    // Тот же журнал, но файл не менялся с начала окна (mtime раньше `since`): не читается.
    const old = new Date(since - 60_000);
    utimesSync(join(owner.dir, TASK_FILES.journal), old, old);
    expect(ownerWorkOf(self.root, self.taskId, since, until).core).toEqual([]);
    clock.advance(1);
    self.task.close();
    owner.task.close();
  });

  it('a step of the owner unit running in the window covers that unit’s copy; a queued-only step, one ended before and one started after the window, and a unit without a copy do not', async () => {
    const { clock, self, owner, at, ours, now } = await home();
    const live = unitWithCopy(owner.task, at('gate-live'), at('repo'));
    const before = unitWithCopy(owner.task, at('gate-before'), at('repo'));
    const after = unitWithCopy(owner.task, at('gate-after'), at('repo'));
    const queued = unitWithCopy(owner.task, at('queued'), at('repo'));
    const bare = newId();
    stepEnded(owner.task, unitStep(owner.task, before, 'final-gate'));
    const liveStep = unitStep(owner.task, live, 'final-gate');
    unitStep(owner.task, queued, 'final-gate', false);
    unitStep(owner.task, bare, 'final-gate');
    clock.advance(10);
    const since = now();
    clock.advance(10);
    stepEnded(owner.task, liveStep);
    clock.advance(10);
    const until = now();
    clock.advance(10);
    unitStep(owner.task, after, 'final-gate');
    const got = ownerWorkOf(self.root, self.taskId, since, until);
    expect(ours(got.session)).toEqual([pathKey(at('gate-live'))]);
    expect(got.core).toEqual([]);
    self.task.close();
    owner.task.close();
  });

  it('only the owner step’s running/checking spans cover its copy: parked on a human question or at the round cap through the window covers nothing; checking through it, answered back into running inside it, running in it and sent to checking after it, and still open at its end do', async () => {
    const { clock, self, owner, at, ours, now } = await home();
    const asked = unitWithCopy(owner.task, at('asked'), at('repo'));
    const capped = unitWithCopy(owner.task, at('capped'), at('repo'));
    const checking = unitWithCopy(owner.task, at('checking'), at('repo'));
    const answered = unitWithCopy(owner.task, at('answered'), at('repo'));
    const open = unitWithCopy(owner.task, at('open'), at('repo'));
    const later = unitWithCopy(owner.task, at('later'), at('repo'));
    const askedStep = unitStep(owner.task, asked, 'work');
    stepMove(owner.task, askedStep, 'ask', 'running', 'waiting-human');
    const cappedStep = unitStep(owner.task, capped, 'work');
    stepMove(owner.task, cappedStep, 'round-cap', 'running', 'round-capped');
    const checkingStep = unitStep(owner.task, checking, 'final-gate');
    stepMove(owner.task, checkingStep, 'check', 'running', 'checking');
    const answeredStep = unitStep(owner.task, answered, 'work');
    stepMove(owner.task, answeredStep, 'ask', 'running', 'waiting-human');
    clock.advance(10);
    const since = now();
    clock.advance(10);
    stepMove(owner.task, answeredStep, 'answered', 'waiting-human', 'running');
    unitStep(owner.task, open, 'final-gate');
    // Шаг пошёл в окне, на проверку ушёл после него: отрезок начинается с `running`, не с `checking`.
    const laterStep = unitStep(owner.task, later, 'final-gate');
    clock.advance(10);
    const until = now();
    clock.advance(10);
    stepMove(owner.task, checkingStep, 'checked-green', 'checking', 'done');
    stepMove(owner.task, askedStep, 'answered', 'waiting-human', 'running');
    stepMove(owner.task, laterStep, 'check', 'running', 'checking');
    stepMove(owner.task, laterStep, 'checked-green', 'checking', 'done');
    const got = ownerWorkOf(self.root, self.taskId, since, until);
    expect(ours(got.session)).toEqual(
      [
        pathKey(at('answered')),
        pathKey(at('checking')),
        pathKey(at('later')),
        pathKey(at('open')),
      ].sort(),
    );
    expect(got.core).toEqual([]);
    self.task.close();
    owner.task.close();
  });

  it('the session road end to end (dry run a2, ts-l-01): the core composing a neighbour task’s unit commit during its final gate is no finding; without the tasks dir it stays a stop', async () => {
    // Настоящий git и настоящая сборка коммитов ядра (`composeUnit`, как в `composeForGate`):
    // дочерняя задача XL стояла на `sibling-copy: head`, потому что соседняя задача собрала
    // коммит своей единицы в своей копии — без сеанса, строкой `publish.composed` после коммита.
    const clock = { bootId: newId(), stamp: () => ({ at: Date.now(), mono: performance.now() }) };
    const d = deps({ clock });
    const fx = mkdtempSync(join(tmpdir(), 'agentdeck-compose-'));
    try {
      const main = join(fx, 'repo');
      const own = join(fx, 'own');
      const neighbour = join(fx, 'neighbour');
      mkdirSync(main);
      git(main, 'init', '-q', '-b', 'main');
      git(main, 'config', 'user.name', 't');
      git(main, 'config', 'user.email', 't@example.com');
      writeFileSync(join(main, 'README.md'), 'x\n');
      git(main, 'add', '.');
      git(main, 'commit', '-q', '-m', 'init');
      const base = spawnSync('git', ['rev-parse', 'HEAD'], {
        cwd: main,
        encoding: 'utf8',
      }).stdout.trim();
      git(main, 'worktree', 'add', '-q', '-b', 'own', own);
      git(main, 'worktree', 'add', '-q', '-b', 'nb', neighbour);
      writeFileSync(join(neighbour, 'piece.txt'), 'unit work\n');
      const tasks = join(fx, 'tasks');
      const self = await openFresh(tasks, d);
      const owner = await openFresh(tasks, d);
      const unitId = unitWithCopy(owner.task, neighbour, main);
      const gate = unitStep(owner.task, unitId, 'final-gate');
      const stateDir = join(fx, 'core-state');
      const { sessionId, stepId } = seedSession(self.task, { stepKind: 'work' });
      const held = await protectedBefore({
        task: self.task,
        sessionId,
        stateDir,
        stepId,
        cwd: own,
        layer: { dirs: [], credentials: [] },
        ownCopies: [],
      });
      const got = await composeUnit(neighbour, 'nb', base, {
        unitMessage: 'Unit work',
        sieve: () => ({ kind: 'refused', spans: [] }),
        convention: null,
      });
      expect(got.shape).toBe('squashed');
      owner.task.append({
        kind: 'publish.composed',
        actor: 'core',
        unitId,
        data: {
          unitId,
          compositionId: newId(),
          treeFp: 'fp',
          shape: got.shape,
          commits: got.commits,
        },
      });
      stepEnded(owner.task, gate);
      const end = { task: self.task, sessionId, stateDir, cwd: own, ownCopies: [], liveCopies: [] };
      expect(await protectedAtEnd({ ...end, tasksDir: tasks, held })).toEqual({ value: [] });
      expect(await protectedAtEnd({ ...end, held })).toMatchObject({
        value: expect.arrayContaining([
          // Путь — из `worktree list` (длинная форма); каталог теста может быть короткой 8.3.
          expect.objectContaining({ root: 'sibling-copy', change: 'head' }),
        ]),
      });
      self.task.close();
      owner.task.close();
    } finally {
      rmSync(fx, { recursive: true, force: true });
    }
  });
});

/** Единица владельца и её копия — строками, какими их пишет ядро (`resource.created` с `unitId`). */
function unitWithCopy(task: LiveTask, worktree: string, repo: string): string {
  const unitId = newId();
  task.append({
    kind: 'unit.created',
    actor: 'core',
    unitId,
    data: {
      unitId,
      repoKey: 'r1',
      branch: `agentdeck/${unitId.slice(0, 8)}`,
      ownedPaths: [],
      ...SOLO_UNIT,
    },
  });
  task.append({
    kind: 'resource.created',
    actor: 'core',
    unitId,
    data: {
      rid: newId(),
      kind: 'copy',
      owner: 'core',
      release: 'task-end',
      ref: JSON.stringify({ worktree, repo }),
    },
  });
  return unitId;
}

/** Шаг единицы: `step.started`, по умолчанию и переход в `running` (шаг ядра без сеанса). */
function unitStep(task: LiveTask, unitId: string, stepKind: string, run = true): string {
  const stepId = newId();
  task.append({
    kind: 'step.started',
    actor: 'core',
    unitId,
    stepId,
    data: { stepId, unitId, stepKind, budgetMs: 600_000, ...FIRST_ROUND },
  });
  if (run)
    task.append({
      kind: 'step.transition',
      actor: 'core',
      stepId,
      data: { stepId, event: 'start', from: 'queued', to: 'running' },
    });
  return stepId;
}

/** Переход шага строкой журнала — как его пишет машина шагов ядра. */
function stepMove(task: LiveTask, stepId: string, event: string, from: string, to: string): void {
  task.append({
    kind: 'step.transition',
    actor: 'core',
    stepId,
    data: { stepId, event, from, to },
  } as Parameters<LiveTask['append']>[0]);
}

/** Конец шага ядра, как у финальной проверки: `checking → done`, затем `step.ended`. */
function stepEnded(task: LiveTask, stepId: string): void {
  task.append({
    kind: 'step.transition',
    actor: 'core',
    stepId,
    data: { stepId, event: 'check', from: 'running', to: 'checking' },
  });
  task.append({
    kind: 'step.transition',
    actor: 'core',
    stepId,
    data: { stepId, event: 'checked-green', from: 'checking', to: 'done' },
  });
  task.append({
    kind: 'step.ended',
    actor: 'core',
    stepId,
    data: { stepId, outcome: 'done', basis: 'core', reason: 'core: gates green' },
  });
}
