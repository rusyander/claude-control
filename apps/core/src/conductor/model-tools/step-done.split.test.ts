import { describe, expect, it } from 'vitest';
import type { StepDoneCall } from '@agentdeck/contracts/core/model-tools';
import { openFresh } from '../../journal/__fixtures__/journal-harness.ts';
import { readJournalLines } from '../../journal/read-lines.ts';
import type { LiveTask } from '../../journal/resume.ts';
import { seedSession, toolDeps } from './__fixtures__/seed.ts';
import { bindingOf } from './binding.ts';
import { handleModelTool } from './model-tools.ts';
import type { ModelToolDeps, SessionBinding, SplitPrecheck } from './model-tools.types.ts';
import { SPLIT_IDENTICAL, SPLIT_REFUSALS_IN_SESSION, SPLIT_REFUSED } from './step-done.ts';

/**
 * Протокол отказа деления внутри `step_done` (P219, P220, A9) на самом `step_done`: суд деления —
 * граница (порт `splitPrecheck`), здесь он задан вердиктом; путь через настоящий суд и настоящий
 * цикл — `conductor/split/precheck.run.test.ts`. Счёт отказов и отпечатки — из журнала шага.
 */

type Units = NonNullable<StepDoneCall['units']>;

async function planStep() {
  const fresh = await openFresh();
  const seeded = seedSession(fresh.task, { stepKind: 'plan' });
  const bound = bindingOf(fresh.task, seeded.sessionId);
  if (!('binding' in bound)) throw new Error(bound.reason);
  return { ...fresh, b: bound.binding };
}

const units = (tag: string): Units => [
  { name: `a-${tag}`, ownedPaths: ['src/**'] },
  { name: `b-${tag}`, ownedPaths: ['src/a.ts'] },
];

const call = (b: SessionBinding, u?: Units): StepDoneCall => ({
  stepId: b.stepId,
  outcome: 'done',
  requirements: [],
  summary: 'plan',
  ...(u ? { units: u } : {}),
});

/** Порт с заданным вердиктом; `calls` — сколько раз суд звали. */
function port(verdict: () => SplitPrecheck | null | Promise<SplitPrecheck | null>) {
  const seen = { calls: 0 };
  const deps: ModelToolDeps = {
    ...toolDeps(),
    splitPrecheck: async () => {
      seen.calls += 1;
      return verdict();
    },
  };
  return { deps, seen };
}

const REFUSED: SplitPrecheck = {
  verdict: 'refused',
  reasons: ['shared-path: src/a.ts is owned by a-1 and b-1', 'dep-cycle: none'],
};

const kinds = (task: LiveTask) => readJournalLines(task.dir, task.taskId).lines.map((l) => l.kind);

const send = (task: LiveTask, b: SessionBinding, deps: ModelToolDeps, u?: Units) =>
  handleModelTool(task, b, 'step_done', call(b, u), deps);

const codeOf = (r: Awaited<ReturnType<typeof send>>) => (r.ok ? 'ok' : r.code);

describe('step_done split precheck: in-session refusals (P219, P220, A9)', () => {
  it('P219 a refused split: ok:false split-refused with every reason, signal step-done-refused, no claim, the step keeps running', async () => {
    const { task, b } = await planStep();
    const { deps, seen } = port(() => REFUSED);
    const reply = await send(task, b, deps, units('1'));
    expect(reply).toMatchObject({ ok: false, code: SPLIT_REFUSED });
    const message = (reply as { message: string }).message;
    expect(message).toContain('shared-path: src/a.ts is owned by a-1 and b-1; dep-cycle: none');
    expect(message).toMatch(/in-session refusal 1 of 3: fix the units and call step_done again/);
    expect(seen.calls).toBe(1);
    expect(kinds(task)).not.toContain('step.claimed');
    expect(kinds(task)).not.toContain('split.proposed');
    expect(task.state.steps[b.stepId]?.state).toBe('running');
    const signal = readJournalLines(task.dir, task.taskId).lines.at(-1)!;
    expect(signal).toMatchObject({
      kind: 'signal',
      stepId: b.stepId,
      data: { signal: 'step-done-refused' },
    });
    task.close();
  });

  it('P220 the same proposal again (keys reordered) is refused split-identical: the judge is not called, no refusal is spent', async () => {
    const { task, b } = await planStep();
    const { deps, seen } = port(() => REFUSED);
    await send(task, b, deps, units('1'));
    const reordered = units('1').map((u) => ({ ownedPaths: u.ownedPaths, name: u.name }));
    const again = await send(task, b, deps, reordered);
    expect(again).toMatchObject({ ok: false, code: SPLIT_IDENTICAL });
    expect((again as { message: string }).message).toMatch(
      /byte-identical.*costs no refusal.*reasons: shared-path: src\/a\.ts/,
    );
    expect(seen.calls).toBe(1);
    // Повтор не тратит отказ: ещё два новых отказа — всё ещё в сессии.
    expect(codeOf(await send(task, b, deps, units('2')))).toBe(SPLIT_REFUSED);
    const third = await send(task, b, deps, units('3'));
    expect(third).toMatchObject({ ok: false, code: SPLIT_REFUSED });
    expect((third as { message: string }).message).toMatch(
      /in-session refusal 3 of 3: the next proposal is claimed as the end of the step unchecked; if the end-of-step judge refuses it, this step ends red/,
    );
    expect(kinds(task)).not.toContain('step.claimed');
    task.close();
  });

  it('F-239, F-264 a call with field errors never reaches the split judge and spends no refusal: the journal holds exactly the one real refusal', async () => {
    const { task, b } = await planStep();
    const { deps, seen } = port(() => REFUSED);
    // Неизвестный id требования — ошибка поля: отвечается до суда деления.
    const bad = await handleModelTool(
      task,
      b,
      'step_done',
      {
        ...call(b, units('1')),
        requirements: [
          { id: '0190f0a0-0000-7000-8000-0000000000ff', state: 'covered', evidence: ['x'] },
        ],
      },
      deps,
    );
    expect(bad).toMatchObject({ ok: false });
    expect(codeOf(bad)).not.toBe(SPLIT_REFUSED);
    expect(seen.calls).toBe(0);
    // Один настоящий отказ — «1 из 3» (счёт из журнала), и в журнале ровно один сигнал отказа.
    const real = await send(task, b, deps, units('2'));
    expect(codeOf(real)).toBe(SPLIT_REFUSED);
    expect((real as { message: string }).message).toMatch(/in-session refusal 1 of 3/);
    const refusals = readJournalLines(task.dir, task.taskId).lines.filter(
      (l) => l.kind === 'signal' && (l.data as { signal?: string }).signal === 'step-done-refused',
    );
    expect(refusals).toHaveLength(1);
    task.close();
  });

  it('A9 the 4th refused proposal is claimed as before (the end of step stops it); the judge ran 3 times', async () => {
    const { task, b } = await planStep();
    const { deps, seen } = port(() => REFUSED);
    const codes: string[] = [];
    for (const tag of ['1', '2', '3', '4'])
      codes.push(codeOf(await send(task, b, deps, units(tag))));
    expect(codes).toEqual([SPLIT_REFUSED, SPLIT_REFUSED, SPLIT_REFUSED, 'ok']);
    expect(seen.calls).toBe(SPLIT_REFUSALS_IN_SESSION);
    expect(kinds(task).filter((k) => k === 'step.claimed')).toHaveLength(1);
    task.close();
  });

  it('F-156, F-269…F-272 parallel calls of one step go in turn: 3 refusals numbered 1, 2, 3 of 3, the judge ran 3 times, the 4th is claimed, the rest see the step gone', async () => {
    const { task, b } = await planStep();
    const { deps, seen } = port(async () => {
      // Суд не мгновенный: без очереди все вызовы успели бы прочесть один и тот же снимок журнала.
      await new Promise((r) => setTimeout(r, 5));
      return REFUSED;
    });
    const replies = await Promise.all(
      ['1', '2', '3', '4', '5', '6'].map((tag) => send(task, b, deps, units(tag))),
    );
    const orders = replies.flatMap((r) =>
      !r.ok && r.code === SPLIT_REFUSED
        ? [/in-session refusal (\d) of 3/.exec(r.message)?.[1]]
        : [],
    );
    expect(orders).toEqual(['1', '2', '3']);
    expect(replies.map(codeOf)).toEqual([
      SPLIT_REFUSED,
      SPLIT_REFUSED,
      SPLIT_REFUSED,
      'ok',
      'step-not-running',
      'step-not-running',
    ]);
    expect(seen.calls).toBe(SPLIT_REFUSALS_IN_SESSION);
    const refusals = readJournalLines(task.dir, task.taskId).lines.filter(
      (l) =>
        l.kind === 'signal' &&
        (l.data as { signal?: string; detail?: string }).signal === 'step-done-refused' &&
        (l.data as { detail?: string }).detail?.startsWith(`${SPLIT_REFUSED}:`),
    );
    expect(refusals).toHaveLength(SPLIT_REFUSALS_IN_SESSION);
    expect(kinds(task).filter((k) => k === 'step.claimed')).toHaveLength(1);
    task.close();
  });

  it('F-273 parallel identical resubmissions stay within the limit: 3 identical refusals, then the claim', async () => {
    const { task, b } = await planStep();
    const { deps } = port(() => REFUSED);
    const first = await send(task, b, deps, units('1'));
    expect(codeOf(first)).toBe(SPLIT_REFUSED);
    const replies = await Promise.all([1, 2, 3, 4, 5].map(() => send(task, b, deps, units('1'))));
    expect(replies.map(codeOf)).toEqual([
      SPLIT_IDENTICAL,
      SPLIT_IDENTICAL,
      SPLIT_IDENTICAL,
      'ok',
      'step-not-running',
    ]);
    task.close();
  });

  it('identical resubmissions are bounded too: the 4th identical one is claimed as before', async () => {
    const { task, b } = await planStep();
    const { deps } = port(() => REFUSED);
    const codes: string[] = [];
    for (let i = 0; i < 5; i += 1) codes.push(codeOf(await send(task, b, deps, units('1'))));
    expect(codes).toEqual([SPLIT_REFUSED, SPLIT_IDENTICAL, SPLIT_IDENTICAL, SPLIT_IDENTICAL, 'ok']);
    task.close();
  });

  it('accepted, no units, a failing judge or no port: the claim goes the old way', async () => {
    const accepted = await planStep();
    const ok = port(() => ({ verdict: 'accepted' }));
    expect(codeOf(await send(accepted.task, accepted.b, ok.deps, units('1')))).toBe('ok');
    accepted.task.close();

    const noUnits = await planStep();
    const none = port(() => REFUSED);
    expect(codeOf(await send(noUnits.task, noUnits.b, none.deps))).toBe('ok');
    expect(none.seen.calls).toBe(0);
    noUnits.task.close();

    const broken = await planStep();
    const throws = port(() => Promise.reject(new Error('registry unreadable')));
    expect(codeOf(await send(broken.task, broken.b, throws.deps, units('1')))).toBe('ok');
    broken.task.close();

    const unwired = await planStep();
    expect(codeOf(await send(unwired.task, unwired.b, toolDeps(), units('1')))).toBe('ok');
    unwired.task.close();
  });
});
