import { afterEach, describe, expect, it } from 'vitest';
import type { StepDoneCall } from '@agentdeck/contracts/core/model-tools';
import { CREATED, openFresh } from '../../journal/__fixtures__/journal-harness.ts';
import { readJournalLines } from '../../journal/read-lines.ts';
import type { LiveTask } from '../../journal/resume.ts';
import { newId } from '../../lib/ids/uuidv7.ts';
import { planHashOf } from '../fusion/index.ts';
import { fusionVerdictOf } from '../intake/fusion-reply.ts';
import { seedSession, toolDeps } from './__fixtures__/seed.ts';
import { bindingOf } from './binding.ts';
import { handleModelTool } from './model-tools.ts';
import type { SessionBinding } from './model-tools.types.ts';

/**
 * `step_done` слияния планов (этап 18, P229b) на настоящем обработчике и журнале: кандидат сдаёт только
 * куски; план задачи со слиянием при сданных кандидатах обязан назвать вердикт; `pick` — куски
 * кандидата байт в байт, иначе счётный отказ с подсказкой `merge`; принятый вердикт — строка
 * `fusion.judged` прямо перед `step.claimed`; без кандидатов поле `fusion` отказано, план — обычный.
 */

type Units = NonNullable<StepDoneCall['units']>;

const units = (tag: string): Units => [
  { name: `api-${tag}`, ownedPaths: ['src/**'] },
  { name: `lib-${tag}`, ownedPaths: ['lib/**'], deps: [`api-${tag}`] },
];

const ROUTES = [
  {
    adapter: 'claude',
    route: { kind: 'cli-login' as const, id: 'cli-login:claude' },
    modelPattern: '*',
  },
  {
    adapter: 'qwen',
    route: { kind: 'local' as const, id: 'local:own' },
    modelPattern: 'qwen-coder',
    roles: ['plan' as const],
  },
  {
    adapter: 'codex',
    route: { kind: 'cli-login' as const, id: 'cli-login:codex' },
    modelPattern: 'gpt-codex',
    roles: ['plan' as const],
  },
];

function created(task: LiveTask, fusion: boolean): void {
  task.append({
    kind: 'task.created',
    actor: 'core',
    data: {
      ...CREATED,
      allowedRoutes: ROUTES,
      defaultAdapter: 'claude',
      lead: { profile: 'balanced', ...(fusion ? { fusion: true as const } : {}) },
    },
  });
}

/** Попытка кандидата слота `slot`: сдавшая `u` и прошедшая проверку; `null` — ещё в работе. */
function candidate(task: LiveTask, unitId: string, slot: number, u: Units | null): string {
  return candidateRun(task, unitId, slot, u).stepId;
}

function candidateRun(task: LiveTask, unitId: string, slot: number, u: Units | null) {
  const stepId = newId();
  const sessionId = newId();
  task.append({
    kind: 'step.started',
    actor: 'core',
    unitId,
    stepId,
    data: {
      stepId,
      unitId,
      stepKind: 'plan',
      budgetMs: 1_200_000,
      stepDefId: `plan-fusion-${slot}`,
      round: 0,
      scenario: CREATED.scenario,
    },
  });
  task.append({
    kind: 'step.transition',
    actor: 'core',
    stepId,
    data: { stepId, event: 'start', from: 'queued', to: 'running' },
  });
  task.append({
    kind: 'session.started',
    actor: 'core',
    stepId,
    sessionId,
    data: {
      sessionId,
      stepId,
      adapter: slot === 1 ? 'qwen' : 'codex',
      cliVersion: '1',
      route:
        slot === 1
          ? { kind: 'local', id: 'local:own' }
          : { kind: 'cli-login', id: 'cli-login:codex' },
      hops: [],
      credentialKind: 'none',
      modelAsked: slot === 1 ? 'qwen-coder' : 'gpt-codex',
      modelServed: null,
      effort: null,
      hostPid: process.pid,
      hostStart: `start-${process.pid}`,
      cliPid: null,
      cliStart: null,
      cwd: '/w',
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
  if (u === null) return { stepId, sessionId };
  task.append({
    kind: 'step.claimed',
    actor: `session:${sessionId}`,
    stepId,
    sessionId,
    data: {
      stepId,
      sessionId,
      claim: { stepId, outcome: 'done', requirements: [], summary: `C${slot}`, units: u },
    },
  });
  task.append({
    kind: 'step.transition',
    actor: 'core',
    stepId,
    data: { stepId, event: 'checked-green', from: 'checking', to: 'done' },
  });
  return { stepId, sessionId };
}

// Каждый тест закрывает свою задачу: журнал держит дескриптор, на Windows его не стереть (F-238).
const opened: LiveTask[] = [];
afterEach(() => {
  for (const t of opened.splice(0)) t.close();
});

async function bench(
  opts: { fusion?: boolean; candidates?: number; stepKind?: string; splitUnit?: boolean } = {},
) {
  const { task } = await openFresh();
  opened.push(task);
  created(task, opts.fusion ?? true);
  const unitId = newId();
  // Единица деления (F-267): куски делят уже сданный план, судья там не нужен.
  if (opts.splitUnit)
    task.append({
      kind: 'unit.created',
      actor: 'core',
      unitId,
      data: {
        unitId,
        repoKey: 'r1',
        branch: 'agentdeck/x',
        ownedPaths: [],
        name: 'u',
        after: [],
        contract: false,
        splitId: newId(),
      },
    });
  // Единица создаётся сеансом судьи ниже; кандидаты — в той же единице, до него.
  const judge = seedSession(task, { stepKind: opts.stepKind ?? 'plan', unitId });
  const ids: string[] = [];
  for (let k = 1; k <= (opts.candidates ?? 2); k++)
    ids.push(candidate(task, unitId, k, units(`c${k}`)));
  const bound = bindingOf(task, judge.sessionId);
  if (!('binding' in bound)) throw new Error(bound.reason);
  return { task, b: bound.binding, candidates: ids };
}

const send = (task: LiveTask, b: SessionBinding, more: Partial<StepDoneCall>) =>
  handleModelTool(
    task,
    b,
    'step_done',
    { stepId: b.stepId, outcome: 'done', requirements: [], summary: 'plan', ...more },
    toolDeps(),
  );

const lines = (task: LiveTask) => readJournalLines(task.dir, task.taskId).lines;
const messageOf = (r: Awaited<ReturnType<typeof send>>) => (r.ok ? '' : r.message);

describe('stage 18 P229b step_done: the judge of candidate plans', () => {
  it('units without a verdict: counted invalid naming the candidates, no claim', async () => {
    const { task, b } = await bench();
    const reply = await send(task, b, { units: units('j') });
    expect(reply).toMatchObject({ ok: false, code: 'invalid' });
    expect(messageOf(reply)).toMatch(/fusion-verdict-missing: candidate plans C1, C2/);
    expect(lines(task).some((l) => l.kind === 'fusion.judged')).toBe(false);
    expect(task.state.steps[b.stepId]?.state).toBe('running');
  });

  it('pick with edited units is refused with the merge hint; identical units are accepted', async () => {
    const { task, b, candidates } = await bench();
    const edited = await send(task, b, {
      units: units('c1'),
      fusion: { verdict: 'pick', picked: 'C2', reasons: ['C2 orders the migration first'] },
    });
    expect(messageOf(edited)).toContain("fusion-pick-differs: your units differ from C2's");
    const ok = await send(task, b, {
      units: units('c2'),
      fusion: { verdict: 'pick', picked: 'C2', reasons: ['C2 orders the migration first'] },
    });
    expect(ok.ok).toBe(true);
    const tail = lines(task).slice(-2);
    expect(tail.map((l) => l.kind)).toEqual(['fusion.judged', 'step.claimed']);
    expect(tail[0]!.data).toMatchObject({
      judgeStepId: b.stepId,
      verdict: 'pick',
      picked: 'C2',
      from: ['C2'],
      reasons: ['C2 orders the migration first'],
      candidates: [
        { label: 'C1', stepId: candidates[0], adapter: 'qwen', model: 'qwen-coder', units: 2 },
        {
          label: 'C2',
          stepId: candidates[1],
          adapter: 'codex',
          planHash: planHashOf(units('c2')),
          units: 2,
        },
      ],
      failed: [],
    });
  });

  it('merge naming a slot that proposed nothing is refused; merge of both is accepted', async () => {
    const { task, b } = await bench();
    const bad = await send(task, b, {
      units: units('m'),
      fusion: { verdict: 'merge', from: ['C1', 'C3'], reasons: ['r'] },
    });
    expect(messageOf(bad)).toMatch(/fusion-unknown-candidate: C3 proposed no plan/);
    const ok = await send(task, b, {
      units: units('m'),
      fusion: { verdict: 'merge', from: ['C1', 'C2'], reasons: ['api from C1, order from C2'] },
    });
    expect(ok.ok).toBe(true);
  });

  it('no candidate proposed: the plan is plain, a fusion field is refused', async () => {
    const { task, b } = await bench({ candidates: 0 });
    const bad = await send(task, b, {
      units: units('o'),
      fusion: { verdict: 'own', reasons: ['r'] },
    });
    expect(messageOf(bad)).toMatch(/fusion-no-candidates/);
    expect((await send(task, b, { units: units('o') })).ok).toBe(true);
    expect(lines(task).some((l) => l.kind === 'fusion.judged')).toBe(false);
  });

  it('fusion not pinned: candidates in the fold change nothing, no verdict asked', async () => {
    const { task, b } = await bench({ fusion: false });
    expect((await send(task, b, { units: units('p') })).ok).toBe(true);
    expect(lines(task).some((l) => l.kind === 'fusion.judged')).toBe(false);
  });

  it('F-99 merge and pick without units are refused, no verdict line, no claim', async () => {
    for (const fusion of [
      { verdict: 'merge', from: ['C1', 'C2'], reasons: ['r'] },
      { verdict: 'pick', picked: 'C1', reasons: ['r'] },
    ] as NonNullable<StepDoneCall['fusion']>[]) {
      // Свой стол на вариант: второй неверный вызов шага — уже счётный отказ без списка полей (P72).
      const { task, b } = await bench();
      const reply = await send(task, b, { fusion });
      expect(reply).toMatchObject({ ok: false, code: 'invalid' });
      expect(messageOf(reply)).toMatch(new RegExp(`fusion-${fusion.verdict}-units`));
      expect(lines(task).some((l) => l.kind === 'fusion.judged')).toBe(false);
      expect(task.state.steps[b.stepId]?.state).toBe('running');
    }
  });

  it('F-242 a judge that says blocked with a valid verdict gets no fusion.judged line', async () => {
    const { task, b } = await bench();
    const reply = await send(task, b, {
      outcome: 'blocked',
      units: units('m'),
      fusion: { verdict: 'merge', from: ['C1', 'C2'], reasons: ['r'] },
    });
    expect(reply.ok).toBe(true);
    expect(lines(task).some((l) => l.kind === 'fusion.judged')).toBe(false);
  });

  it('F-66 done without units and without a verdict is refused too: the candidate plans may not vanish unjudged', async () => {
    const { task, b } = await bench();
    const reply = await send(task, b, {});
    expect(reply).toMatchObject({ ok: false, code: 'invalid' });
    expect(messageOf(reply)).toMatch(/fusion-verdict-missing: candidate plans C1, C2/);
    expect(task.state.steps[b.stepId]?.state).toBe('running');
    expect(lines(task).some((l) => l.kind === 'step.claimed' && l.stepId === b.stepId)).toBe(false);
  });

  it('F-66 control: own without units is a valid plan of the judge itself', async () => {
    const { task, b } = await bench();
    const reply = await send(task, b, {
      fusion: { verdict: 'own', reasons: ['both miss the api'] },
    });
    expect(reply.ok).toBe(true);
    expect(lines(task).filter((l) => l.kind === 'fusion.judged')).toHaveLength(1);
  });

  it('F-116 partial with a verdict keeps it: fusion.judged is written and the estimate reply shows it', async () => {
    const { task, b } = await bench();
    const reply = await send(task, b, {
      outcome: 'partial',
      units: units('c1'),
      fusion: { verdict: 'pick', picked: 'C1', reasons: ['C1 is complete'] },
    });
    expect(reply.ok).toBe(true);
    const judged = lines(task).filter((l) => l.kind === 'fusion.judged');
    expect(judged).toHaveLength(1);
    expect(fusionVerdictOf(lines(task))).toEqual({
      verdict: 'pick',
      picked: 'C1',
      from: ['C1'],
      reasons: ['C1 is complete'],
    });
  });

  it('F-116 partial without a verdict is refused like done', async () => {
    const { task, b } = await bench();
    const reply = await send(task, b, { outcome: 'partial', units: units('j') });
    expect(messageOf(reply)).toMatch(/fusion-verdict-missing/);
  });

  it('F-254 F-266 a judge that says blocked needs no verdict: neither a count refusal nor a line', async () => {
    for (const more of [{ units: units('b') }, {}] as Partial<StepDoneCall>[]) {
      const { task, b } = await bench();
      const reply = await send(task, b, { outcome: 'blocked', ...more });
      expect(reply.ok).toBe(true);
      expect(lines(task).some((l) => l.kind === 'fusion.judged')).toBe(false);
      expect(
        lines(task).filter(
          (l) =>
            l.kind === 'signal' && (l.data as { signal?: string }).signal === 'step-done-invalid',
        ),
      ).toEqual([]);
    }
  });

  it('F-255 F-256 units byte-identical to a candidate are a pick: merge (of both, of the other one) and own are refused', async () => {
    const cases: [string, NonNullable<StepDoneCall['fusion']>, RegExp][] = [
      [
        'merge both',
        { verdict: 'merge', from: ['C1', 'C2'], reasons: ['r'] },
        /fusion-merge-identical: .*C1/,
      ],
      [
        'merge other',
        { verdict: 'merge', from: ['C2'], reasons: ['r'] },
        /fusion-merge-identical: .*C1/,
      ],
      ['merge alone', { verdict: 'merge', from: ['C1'], reasons: ['r'] }, /fusion-merge-one/],
      ['own', { verdict: 'own', reasons: ['r'] }, /fusion-own-identical: .*C1/],
    ];
    for (const [name, fusion, re] of cases) {
      const { task, b } = await bench();
      const reply = await send(task, b, { units: units('c1'), fusion });
      expect(messageOf(reply), name).toMatch(re);
      expect(
        lines(task).some((l) => l.kind === 'fusion.judged'),
        name,
      ).toBe(false);
    }
    const { task, b } = await bench();
    const ok = await send(task, b, {
      units: units('mixed'),
      fusion: { verdict: 'merge', from: ['C1', 'C2'], reasons: ['r'] },
    });
    expect(ok.ok).toBe(true);
  });

  it('F-262 F-267 the fusion field is refused on a work step of a fusion task and on a plan step of a split unit', async () => {
    const cases: [{ stepKind?: string; splitUnit?: boolean }, RegExp][] = [
      [{ stepKind: 'work' }, /not allowed for step kind work \(only plan\)/],
      [{ splitUnit: true }, /fusion-not-applicable/],
    ];
    for (const [opts, re] of cases) {
      const { task, b } = await bench(opts);
      const reply = await send(task, b, {
        units: units('p'),
        fusion: { verdict: 'own', reasons: ['r'] },
      });
      expect(reply).toMatchObject({ ok: false, code: 'invalid' });
      expect(messageOf(reply) || JSON.stringify(reply)).toMatch(re);
      expect(lines(task).some((l) => l.kind === 'fusion.judged')).toBe(false);
    }
    // Контроль: такой же шаг плана единицы деления без поля идёт как обычный.
    const { task, b } = await bench({ splitUnit: true });
    expect((await send(task, b, { units: units('p') })).ok).toBe(true);
    expect(lines(task).some((l) => l.kind === 'fusion.judged')).toBe(false);
  });

  it('F-241 the fusion field of a task that was not created with fusion is refused, not accepted silently', async () => {
    const { task, b } = await bench({ fusion: false });
    const reply = await send(task, b, {
      units: units('p'),
      fusion: { verdict: 'own', reasons: ['r'] },
    });
    expect(reply).toMatchObject({ ok: false, code: 'invalid' });
    expect(messageOf(reply)).toMatch(/fusion-not-applicable/);
    expect((await send(task, b, { units: units('p') })).ok).toBe(true);
  });
});

describe('stage 18 P229a step_done: a candidate plan', () => {
  it('sends units only: none refused, a verdict refused', async () => {
    const { task } = await openFresh();
    created(task, true);
    const unitId = newId();
    candidate(task, unitId, 1, units('x'));
    // Кандидат слота 2 в работе, со своим сеансом.
    const run = candidateRun(task, unitId, 2, null);
    const bound = bindingOf(task, run.sessionId);
    if (!('binding' in bound)) throw new Error(bound.reason);
    const b = bound.binding;
    const none = await send(task, b, {});
    expect(messageOf(none)).toContain('fusion-candidate: a candidate plan names its units');
    const verdict = await send(task, b, {
      units: units('y'),
      fusion: { verdict: 'own', reasons: ['r'] },
    });
    expect(messageOf(verdict)).toContain(
      'fusion-candidate: field fusion is not for a candidate plan',
    );
  });
});
