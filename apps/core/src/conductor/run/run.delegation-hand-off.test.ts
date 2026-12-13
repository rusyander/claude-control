import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { JournalLine } from '@agentdeck/contracts/core/journal';
import type { ModelToolReply } from '@agentdeck/contracts/core/model-tools';
import type { LiveTask } from '../../journal/resume.ts';
import { bindingOf } from '../model-tools/binding.ts';
import {
  HAND_OFF_BUSY,
  HAND_OFF_CHECK,
  HAND_OFF_DEPTH,
  HAND_OFF_OPEN,
  HAND_OFF_PATHS,
} from '../model-tools/hand-off.ts';
import { handleModelTool } from '../model-tools/model-tools.ts';
import type { ModelToolDeps, SessionBinding } from '../model-tools/model-tools.types.ts';
import type { Stand } from './__fixtures__/run-harness.ts';
import {
  PIECE,
  runDelegation,
  STAND_REGISTRY,
  tierRows,
  type DelegationRun,
  type DelegationSetup,
} from './__fixtures__/delegation-stand.ts';

/**
 * Передача куска из сессии (этап 18, WP8, P228, развилка A4) на настоящем цикле дирижёра: шаг
 * работы единицы (роль «реализация», реализация не делегируется — шаг на D) зовёт `hand_off` через
 * настоящий вход инструментов модели. Кусок идёт дочерним шагом той же единицы; куда — решает суд
 * `delegate` → `tier` над куском (его пути и проверка), ступени после шага — настоящие крючки
 * проводки (L2 — суд владения). Исход читается `core_state`; `step_done` родителя до исхода —
 * отказ. Модель — заглушка по HTTP, как у S1–S8.
 */

let run: DelegationRun | null = null;
afterEach(async () => {
  await run?.stub.close();
  run = null;
});

const PARENT_FILE = 'src/b.ts';
const PARENT_BODY = 'export const b = 1;\n';
const CHILD_BODY = 'export const a = 3;\n';

const DEPS = {
  records: () => ({ unknown: 'no records on the stand' }),
  // Тот же реестр, что у суда `delegate` стенда: проверка вызова сверяется с ним до записи передачи.
  checkRegistry: () => ({ value: STAND_REGISTRY }),
  humanPolicy: () => ({}) as never,
} as unknown as ModelToolDeps;

/** Шаг вида и круга с живым сеансом: id шага и привязка сеанса. */
function liveStep(task: LiveTask, defId: string, round = 0): SessionBinding | null {
  for (const [sessionId, sess] of Object.entries(task.state.sessions)) {
    const rec = task.state.steps[sess.stepId];
    if (!rec || rec.stepDefId !== defId || rec.round !== round || rec.state !== 'running') continue;
    if (sess.state === 'ended' || sess.state === 'lost') continue;
    const got = bindingOf(task, sessionId);
    if ('binding' in got) return got.binding;
  }
  return null;
}

async function bindingWhenLive(s: Stand, defId: string): Promise<SessionBinding> {
  await s.until((t) => liveStep(t, defId) !== null, 10_000);
  return liveStep(s.task, defId)!;
}

const tool = (s: Stand, b: SessionBinding, name: string, input: unknown) =>
  handleModelTool(s.task, b, name, input, DEPS) as ModelToolReply | Promise<ModelToolReply>;

const codeOf = (r: ModelToolReply): string | null => (r.ok ? null : r.code);

const settled = (t: LiveTask): boolean =>
  Object.values(t.state.handOffs ?? {}).some((h) => h.settled !== null);

interface Seen {
  outside: string | null;
  badCheck: string | null;
  opened: ModelToolReply | null;
  busy: string | null;
  doneWhileOpen: string | null;
  depth: string | null;
  view: unknown;
}

/**
 * Ход теста: родитель держит шаг, зовёт `hand_off` (путь вне единицы — отказ, затем кусок
 * `src/a.ts`), вторая передача и `step_done` до исхода — отказы; дочерний шаг (если держится)
 * пробует передать дальше — отказ глубины. После закрытия — `core_state` и «готово» родителя.
 */
function driver(seen: Seen, childHolds: boolean): (s: Stand) => Promise<void> {
  return async (s) => {
    const parent = await bindingWhenLive(s, 'work');
    seen.outside = codeOf(
      await tool(s, parent, 'hand_off', {
        what: 'write a',
        paths: ['tools/x.ts'],
        check: 'unit-tests',
      }),
    );
    seen.badCheck = codeOf(
      await tool(s, parent, 'hand_off', {
        what: 'write a',
        paths: [PIECE],
        check: 'no-such-check',
      }),
    );
    seen.opened = await tool(s, parent, 'hand_off', {
      what: 'set a to 3',
      paths: [PIECE],
      check: 'unit-tests',
    });
    seen.busy = codeOf(
      await tool(s, parent, 'hand_off', { what: 'again', paths: [PIECE], check: 'unit-tests' }),
    );
    seen.doneWhileOpen = codeOf(
      await tool(s, parent, 'step_done', {
        stepId: parent.stepId,
        outcome: 'done',
        requirements: [],
        summary: 'work',
      }),
    );
    if (childHolds) {
      const child = await bindingWhenLive(s, 'hand-off-1');
      seen.depth = codeOf(
        await tool(s, child, 'hand_off', { what: 'deeper', paths: [PIECE], check: 'unit-tests' }),
      );
      s.port.act(child.stepId, 'claim');
    }
    await s.until(settled, 20_000);
    const state = await tool(s, parent, 'core_state', {});
    seen.view = state.ok ? (state.result as { handOffs?: unknown }).handOffs : state;
    s.port.act(parent.stepId, 'claim');
  };
}

const freshSeen = (): Seen => ({
  outside: null,
  badCheck: null,
  opened: null,
  busy: null,
  doneWhileOpen: null,
  depth: null,
  view: null,
});

async function handOffRun(
  more: Partial<DelegationSetup>,
  childHolds: boolean,
): Promise<{ run: DelegationRun; seen: Seen }> {
  const seen = freshSeen();
  const r = await runDelegation({
    unitRole: 'implement',
    unitPaths: [PIECE, PARENT_FILE],
    untilMs: 30_000,
    timeoutMs: 10_000,
    model: { 'work:0': 'hold', ...(childHolds ? { 'hand-off-1:0': 'hold' as const } : {}) },
    edits: { 'work:0': { [PARENT_FILE]: PARENT_BODY }, 'hand-off-1:0': { [PIECE]: CHILD_BODY } },
    drive: driver(seen, childHolds),
    ...more,
  });
  return { run: r, seen };
}

type HandOffLine = JournalLine<'handoff.requested'> | JournalLine<'handoff.settled'>;
const handOffLines = (r: DelegationRun): HandOffLine[] =>
  r.lines().filter((l): l is HandOffLine => l.kind.startsWith('handoff.'));

const rows = (r: DelegationRun): string[] =>
  tierRows(r).map((t) => `${t.stepDefId}:${t.round}:${t.out.delegated ?? false}`);

describe('stage 18 WP8: hand-off from an agent session (P228)', () => {
  it('allowed: the piece runs on the delegate, the parent stays on D; refusals named; outcome via core_state', async () => {
    const got = await handOffRun({}, true);
    run = got.run;
    expect(got.seen.outside).toBe(HAND_OFF_PATHS);
    expect(got.seen.badCheck).toBe(HAND_OFF_CHECK);
    expect(Object.keys(got.run.stand.task.state.handOffs ?? {})).toHaveLength(1);
    expect(got.seen.opened).toMatchObject({ ok: true, result: { state: 'open' } });
    expect(got.seen.busy).toBe(HAND_OFF_BUSY);
    expect(got.seen.doneWhileOpen).toBe(HAND_OFF_OPEN);
    expect(got.seen.depth).toBe(HAND_OFF_DEPTH);
    expect(got.seen.view).toMatchObject([{ paths: [PIECE], check: 'unit-tests', state: 'done' }]);
    expect(run.stand.task.state.task).toBe('done');
    expect(rows(run)).toEqual(['work:0:false', 'hand-off-1:0:true', 'review:0:false']);
    const child = tierRows(run)[1]!;
    expect(child.out.route).toBe('local:own');
    const lines = handOffLines(run);
    expect(lines.map((l) => l.kind)).toEqual(['handoff.requested', 'handoff.settled']);
    const requested = (lines[0] as JournalLine<'handoff.requested'>).data;
    expect(requested).toMatchObject({ defId: 'hand-off-1', paths: [PIECE], check: 'unit-tests' });
    const done = (lines[1] as JournalLine<'handoff.settled'>).data;
    expect(done.outcome).toBe('done');
    expect(run.stand.task.state.steps[done.childStepId!]?.stepDefId).toBe('hand-off-1');
    expect(readFileSync(join(run.repo, PIECE), 'utf8')).toBe(CHILD_BODY);
    expect(readFileSync(join(run.repo, PARENT_FILE), 'utf8')).toBe(PARENT_BODY);
  }, 90_000);

  it('keep: the piece coverage is unknown (no registry) — the child stays on D', async () => {
    ({ run } = await handOffRun({ registry: null }, false));
    expect(run.stand.task.state.task).toBe('done');
    expect(rows(run)).toEqual(['work:0:false', 'hand-off-1:0:false', 'review:0:false']);
    const settledLine = handOffLines(run).at(-1) as JournalLine<'handoff.settled'>;
    expect(settledLine.data.outcome).toBe('done');
  }, 90_000);

  it('red rung: a delegate edit outside the unit is refused by L2 and the piece is redone on D; the parent edit survives', async () => {
    ({ run } = await handOffRun(
      {
        edits: {
          'work:0': { [PARENT_FILE]: PARENT_BODY },
          'hand-off-1:0': { [PIECE]: CHILD_BODY, 'tools/other.ts': 'export {};\n' },
        },
      },
      false,
    ));
    expect(run.stand.task.state.task).toBe('done');
    expect(rows(run)).toEqual([
      'work:0:false',
      'hand-off-1:0:true',
      'hand-off-1:1:false',
      'review:0:false',
    ]);
    expect(tierRows(run)[2]?.out.cause).toMatchObject({ why: 'delegated-failure' });
    const settledLine = handOffLines(run).at(-1) as JournalLine<'handoff.settled'>;
    expect(settledLine.data.outcome).toBe('done');
    expect(run.stand.task.state.steps[settledLine.data.childStepId!]?.round).toBe(1);
    // Черновик делегата выброшен только в путях передачи и вне единицы; правка родителя цела.
    expect(existsSync(join(run.repo, 'tools/other.ts'))).toBe(false);
    expect(readFileSync(join(run.repo, PIECE), 'utf8')).not.toBe(CHILD_BODY);
    expect(readFileSync(join(run.repo, PARENT_FILE), 'utf8')).toBe(PARENT_BODY);
  }, 90_000);

  it('red rung: a delegate edit to another file of the same unit is refused by L2 (the hand-off paths are narrower) and the piece is redone on D; the parent edit survives', async () => {
    ({ run } = await handOffRun(
      {
        edits: {
          'work:0': { [PARENT_FILE]: PARENT_BODY },
          'hand-off-1:0': { [PIECE]: CHILD_BODY, [PARENT_FILE]: 'export const b = 2;\n' },
        },
      },
      false,
    ));
    expect(run.stand.task.state.task).toBe('done');
    expect(rows(run)).toEqual([
      'work:0:false',
      'hand-off-1:0:true',
      'hand-off-1:1:false',
      'review:0:false',
    ]);
    expect(tierRows(run)[2]?.out.cause).toMatchObject({ why: 'delegated-failure' });
    // Правка делегата чужого файла единицы откачена к тому, что там оставил родитель; кусок — к базе.
    expect(readFileSync(join(run.repo, PARENT_FILE), 'utf8')).toBe(PARENT_BODY);
    expect(readFileSync(join(run.repo, PIECE), 'utf8')).not.toBe(CHILD_BODY);
    const outsideSeen = run
      .lines()
      .filter(
        (l): l is JournalLine<'decision'> =>
          l.kind === 'decision' && (l as JournalLine<'decision'>).data.class === 'ownership',
      )
      .map((l) => (l.data.output as { outside?: string[] }).outside ?? []);
    expect(outsideSeen.some((o) => o.includes(PARENT_FILE))).toBe(true);
  }, 90_000);

  it('restart with an open hand-off (F-153): the hand-off stays open, the same child step goes on, the parent is still held back, the task ends done', async () => {
    const after: {
      openBefore: string | null;
      childBefore: string | null;
      settledAfter: unknown;
      busy: string | null;
      parentDone: string | null;
      childAfter: string | null;
      onlyOne: number;
    } = {
      openBefore: null,
      childBefore: null,
      settledAfter: 'unset',
      busy: null,
      parentDone: null,
      childAfter: null,
      onlyOne: 0,
    };
    run = await runDelegation({
      unitRole: 'implement',
      unitPaths: [PIECE, PARENT_FILE],
      untilMs: 30_000,
      timeoutMs: 10_000,
      model: { 'work:0': 'hold', 'hand-off-1:0': 'hold' },
      edits: { 'work:0': { [PARENT_FILE]: PARENT_BODY }, 'hand-off-1:0': { [PIECE]: CHILD_BODY } },
      drive: async (s) => {
        const parent = await bindingWhenLive(s, 'work');
        const opened = await tool(s, parent, 'hand_off', {
          what: 'set a to 3',
          paths: [PIECE],
          check: 'unit-tests',
        });
        after.openBefore = opened.ok ? (opened.result as { state: string }).state : null;
        after.childBefore = (await bindingWhenLive(s, 'hand-off-1')).stepId;
        await s.restart();
        const handOffs = Object.values(s.task.state.handOffs ?? {});
        after.onlyOne = handOffs.length;
        // «Записи нет» и «открыта» — разные исходы: первое не сливается с `null` (F-289).
        after.settledAfter = handOffs[0] === undefined ? 'absent' : (handOffs[0].settled ?? null);
        const parentAgain = await bindingWhenLive(s, 'work');
        after.busy = codeOf(
          await tool(s, parentAgain, 'hand_off', {
            what: 'again',
            paths: [PIECE],
            check: 'unit-tests',
          }),
        );
        after.parentDone = codeOf(
          await tool(s, parentAgain, 'step_done', {
            stepId: parentAgain.stepId,
            outcome: 'done',
            requirements: [],
            summary: 'work',
          }),
        );
        const childAgain = await bindingWhenLive(s, 'hand-off-1');
        after.childAfter = childAgain.stepId;
        s.port.act(childAgain.stepId, 'claim');
        await s.until(settled, 20_000);
        s.port.act(parentAgain.stepId, 'claim');
      },
    });
    expect(after.openBefore).toBe('open');
    expect(after.onlyOne).toBe(1);
    expect(after.settledAfter).toBeNull();
    expect(after.busy).toBe(HAND_OFF_BUSY);
    expect(after.parentDone).toBe(HAND_OFF_OPEN);
    expect(after.childAfter).toBe(after.childBefore);
    expect(run.stand.task.state.task).toBe('done');
    expect(rows(run)).toEqual(['work:0:false', 'hand-off-1:0:true', 'review:0:false']);
    expect(handOffLines(run).map((l) => l.kind)).toEqual(['handoff.requested', 'handoff.settled']);
  }, 90_000);
});
