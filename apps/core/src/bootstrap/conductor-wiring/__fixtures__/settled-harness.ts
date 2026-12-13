import type { JournalLine } from '@agentdeck/contracts/core/journal';
import type { ModelToolReply } from '@agentdeck/contracts/core/model-tools';
import type { StepDef } from '@agentdeck/contracts/core/scenario';
import { expect } from 'vitest';
import { seedStep } from '../../../conductor/gates/__fixtures__/ts-l-03-split.ts';
import { bindingOf } from '../../../conductor/model-tools/binding.ts';
import { handleModelTool } from '../../../conductor/model-tools/model-tools.ts';
import { seedSession, toolDeps } from '../../../conductor/model-tools/__fixtures__/seed.ts';
import type {
  ModelToolDeps,
  RecordVerdict,
} from '../../../conductor/model-tools/model-tools.types.ts';
import type { ConductorHooks, StepCtx } from '../../../conductor/run/run.types.ts';
import { MINI_SCENARIO } from '../../../journal/__fixtures__/journal-harness.ts';
import { readJournalLines } from '../../../journal/read-lines.ts';
import type { LiveTask } from '../../../journal/resume.ts';
import { newId } from '../../../lib/ids/uuidv7.ts';
import type { ConductorWiringDeps } from '../conductor-wiring.types.ts';
import { requirementsHooks } from '../requirements.ts';

/**
 * Дорога настоящая (P216-стенд, тот же путь, что `requirements.shared-handoff.test.ts`): `step_done`
 * через инструмент модели, затем `postStep` крючка требований (суд, строки решения и вердикта,
 * вердикт шага), затем `preStep` следующего шага (бриф). Подменён лишь читатель записей и дифф
 * единицы — внешняя граница: тест называет, какие файлы шаг изменил.
 */

export const WORK: StepDef = { ...(MINI_SCENARIO.steps[0] as StepDef), id: 'work', kind: 'work' };
export const REVIEW: StepDef = { ...WORK, id: 'review', kind: 'review' };

type PostStepOut = Awaited<ReturnType<NonNullable<ConductorHooks['postStep']>>>;

/** Запись проверки, прошедшая суд `step_done`: ключ равен ключу на дереве, замыкание покрывает дифф. */
export const REC = 'rec-settled';

export function depsFor(
  changed: readonly string[],
  records: Record<string, RecordVerdict> = { [REC]: 'pass' },
): ModelToolDeps {
  const base = toolDeps(records);
  return {
    ...base,
    evidence: { ...base.evidence!, changed: async () => ({ value: [...changed] }) },
  };
}

export function wiringOf(task: LiveTask, deps: ModelToolDeps): ConductorWiringDeps {
  return {
    registry: {
      live: (id: string) => (id === task.taskId ? task : undefined),
      mask: (text: string) => ({ text }),
    },
    verifier: { verify: { records: deps.records, evidence: deps.evidence } },
    note: () => undefined,
  } as unknown as ConductorWiringDeps;
}

export interface StepRun {
  reply: ModelToolReply;
  /** Исход `postStep`; `null` — вызов `step_done` отказан, шаг не заявлен. */
  out: PostStepOut | null;
  stepId: string;
}

/**
 * Шаг единицы: `step_done` через инструмент модели; принят — затем `postStep` крючка.
 * `changed` — файлы, которые шаг изменил против базы единицы.
 */
export async function runStep(
  task: LiveTask,
  unitId: string,
  fields: Record<string, unknown>,
  opts: { def?: StepDef; changed?: readonly string[]; cross?: boolean } = {},
): Promise<StepRun> {
  const def = opts.def ?? REVIEW;
  const s = seedSession(task, { stepKind: def.kind, unitId });
  // Второе ревью (P185): решение `tier` шага с исключённым переходником первого ревьюера.
  if (opts.cross)
    task.append({
      kind: 'decision',
      actor: 'core',
      stepId: s.stepId,
      data: {
        decisionId: newId(),
        class: 'tier',
        inputs: [],
        facts: [],
        numbers: { avoided: 0 },
        reasons: [],
        output: {},
      } as never,
    });
  const bound = bindingOf(task, s.sessionId);
  if (!('binding' in bound)) throw new Error(bound.reason);
  const deps = depsFor(opts.changed ?? ['src/a.ts']);
  const reply = await handleModelTool(
    task,
    bound.binding,
    'step_done',
    {
      stepId: s.stepId,
      outcome: 'done',
      requirements: [],
      summary: def.kind,
      ...(def.kind === 'review'
        ? { findings: [], requirementsReview: { complete: true, added: [] } }
        : {}),
      ...fields,
    },
    deps,
  );
  if (!reply.ok) return { reply, out: null, stepId: s.stepId };
  const ctx: StepCtx = {
    taskId: task.taskId,
    unitId,
    repoKey: 'r1',
    copyDir: null,
    stepId: s.stepId,
    def,
    round: 0,
    sessionId: s.sessionId,
  };
  // Заявление уже записано инструментом модели: крючку его не передают (`null`).
  return {
    reply,
    out: await requirementsHooks(wiringOf(task, deps)).postStep!(ctx, null),
    stepId: s.stepId,
  };
}

/** Шаг, который обязан быть принят: отказ `step_done` — провал теста с его текстом. */
export async function mustStep(
  task: LiveTask,
  unitId: string,
  fields: Record<string, unknown>,
  opts: { def?: StepDef; changed?: readonly string[]; cross?: boolean } = {},
): Promise<StepRun & { out: PostStepOut }> {
  const run = await runStep(task, unitId, fields, opts);
  expect(run.reply, JSON.stringify(run.reply)).toMatchObject({ ok: true });
  return run as StepRun & { out: PostStepOut };
}

export async function briefText(task: LiveTask, unitId: string, def: StepDef): Promise<string> {
  const ctx = {
    taskId: task.taskId,
    unitId,
    repoKey: 'r1',
    copyDir: null,
    stepId: seedStep(task, unitId, def.kind),
    def,
    round: 0,
    sessionId: undefined,
  } as unknown as StepCtx;
  const got = await requirementsHooks(wiringOf(task, toolDeps())).preStep!(ctx);
  return got.sections.find((x) => x.id === 'requirements')?.text ?? '';
}

export const linesOf = (task: LiveTask): JournalLine[] =>
  readJournalLines(task.dir, task.taskId).lines;

export function verdictLines(task: LiveTask, id: string): JournalLine<'requirement.verdict'>[] {
  return linesOf(task).filter(
    (l) =>
      l.kind === 'requirement.verdict' &&
      (l.data as { requirementId: string }).requirementId === id,
  ) as JournalLine<'requirement.verdict'>[];
}

export const coveredClaim = (id: string, evidence: string[] = [REC]) => ({
  id,
  state: 'covered',
  evidence,
});
export const naClaim = (id: string, evidence: string) => ({ id, state: 'n/a', evidence });
export const confirmation = (
  id: string,
  verdict: 'confirmed' | 'refuted',
  reason = 'compared',
) => ({
  target: { kind: 'requirement', id },
  verdict,
  reason,
});
