import type { JournalLine } from '@agentdeck/contracts/core/journal';
import type { StepDef } from '@agentdeck/contracts/core/scenario';
import { describe, expect, it } from 'vitest';
import {
  DOCS_GATE_REASON,
  seedStep,
  seedTsL03Split,
  type TsL03Opts,
  type UnitKey,
} from '../../conductor/gates/__fixtures__/ts-l-03-split.ts';
import { bindingOf } from '../../conductor/model-tools/binding.ts';
import { handleModelTool } from '../../conductor/model-tools/model-tools.ts';
import { seedSession, toolDeps } from '../../conductor/model-tools/__fixtures__/seed.ts';
import { confirmRequestRows } from '../../conductor/requirements/__fixtures__/confirm-rows.ts';
import { openInScope, unitRequirementScope } from '../../conductor/requirements/index.ts';
import type { StepCtx } from '../../conductor/run/run.types.ts';
import { MINI_SCENARIO, openFresh } from '../../journal/__fixtures__/journal-harness.ts';
import { readJournalLines } from '../../journal/read-lines.ts';
import type { LiveTask } from '../../journal/resume.ts';
import type { ConductorWiringDeps } from './conductor-wiring.types.ts';
import { briefOf, PASSED_NOTE, requirementsHooks } from './requirements.ts';

/**
 * P216 (настоящий прогон этапа 13 ts-l-03, 24.11): ревью docs-gate записало R2/R4/R8 n/a «владеет
 * core-archive, дерево требования НЕ выполняет», и n/a закрыло их для всех — `archiveAccount`
 * остался без проверки остатка, задача кончилась `done` с красным скрытым тестом. Дорога настоящая:
 * `step_done` ревью через инструмент модели, затем `postStep` крючка требований (суд, строки
 * решения и вердикта, вердикт шага), затем `preStep` следующего держателя (бриф). Отпуск n/a, у
 * которого есть держатель дальше по цепочке, не вердикт задачи.
 *
 * @covers bootstrap/conductor-wiring/requirements.ts
 */

const STEP: StepDef = { ...(MINI_SCENARIO.steps[0] as StepDef), id: 'work', kind: 'work' };
const REVIEW: StepDef = { ...STEP, id: 'review', kind: 'review' };

type StepDone = Record<string, unknown>;

const na = (id: string, evidence: string) => ({ id, state: 'n/a', evidence });

function wiringOf(task: LiveTask, deps = toolDeps()): ConductorWiringDeps {
  return {
    registry: {
      live: (id: string) => (id === task.taskId ? task : undefined),
      mask: (text: string) => ({ text }),
    },
    verifier: { verify: { records: deps.records, evidence: deps.evidence } },
    note: () => undefined,
  } as unknown as ConductorWiringDeps;
}

/** Шаг единицы: `step_done` через инструмент модели, затем `postStep` крючка требований. */
async function stepOf(task: LiveTask, unitId: string, fields: StepDone, def: StepDef = REVIEW) {
  const s = seedSession(task, { stepKind: def.kind, unitId });
  const bound = bindingOf(task, s.sessionId);
  if (!('binding' in bound)) throw new Error(bound.reason);
  const deps = toolDeps();
  // Строки запроса единицы деления ревью подтверждает само (G2b), кроме тех, что оно отпускает как n/a.
  const released = ((fields.requirements ?? []) as { id: string; state: string }[])
    .filter((r) => r.state === 'n/a')
    .map((r) => r.id);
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
        ? {
            findings: [],
            requirementsReview: { complete: true, added: [] },
            confirmations: confirmRequestRows(task, unitId, { except: released }),
          }
        : {}),
      ...fields,
    },
    deps,
  );
  expect(reply).toMatchObject({ ok: true });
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
    out: await requirementsHooks(wiringOf(task, deps)).postStep!(ctx, null),
    stepId: s.stepId,
  };
}

async function briefText(task: LiveTask, unitId: string, def: StepDef): Promise<string> {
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
  const got = await requirementsHooks(wiringOf(task)).preStep!(ctx);
  return got.sections.find((x) => x.id === 'requirements')?.text ?? '';
}

async function stand(opts?: TsL03Opts) {
  const { task } = await openFresh();
  const split = seedTsL03Split(task, opts);
  const lines = (): JournalLine[] => readJournalLines(task.dir, task.taskId).lines;
  const verdictLines = (id: string) =>
    lines().filter(
      (l) =>
        l.kind === 'requirement.verdict' &&
        (l.data as { requirementId: string }).requirementId === id,
    ) as JournalLine<'requirement.verdict'>[];
  const verdictOf = (n: number) => task.state.requirements[split.req[n]!]!.verdict;
  const scopeOf = (unit: UnitKey) => unitRequirementScope(task.state, lines(), split.units[unit]);
  /** Вердикт `covered`, записанный судьёй по шагу `work` единицы (как на seq 2415 прогона для R8). */
  const coveredBy = (unit: UnitKey, n: number) => {
    const stepId = seedStep(task, split.units[unit], 'work');
    task.append({
      kind: 'requirement.verdict',
      actor: 'core',
      stepId,
      data: {
        requirementId: split.req[n]!,
        verdict: 'covered',
        evidence: ['rec-seeded'],
        reason: 'seeded',
        decisionSeq: task.state.seq,
      },
    });
  };
  const releaseDocs = () =>
    stepOf(task, split.units.docs, {
      requirements: [2, 4, 8].map((n) => na(split.req[n]!, DOCS_GATE_REASON[n as 2 | 4 | 8])),
    });
  return { task, split, lines, verdictLines, verdictOf, scopeOf, coveredBy, releaseDocs };
}

describe('P216: a unit that does not own the work cannot close a requirement another unit holds', () => {
  it('docs-gate review n/a for R2/R4/R8 → no n/a verdict line; R2/R4 stay open; R8 is demoted to open «passed on by unit docs-gate»; core-archive now holds R2/R4', async () => {
    const c = await stand();
    c.coveredBy('docs', 8);
    const { out } = await c.releaseDocs();
    expect(out.verdict).toEqual({ ok: true });
    for (const n of [2, 4, 8])
      expect(c.verdictLines(c.split.req[n]!).map((l) => l.data.verdict)).not.toContain('n/a');
    expect(c.verdictOf(2)).toBe('open');
    expect(c.verdictOf(4)).toBe('open');
    expect(c.verdictLines(c.split.req[2]!)).toHaveLength(0);
    expect(c.verdictOf(8)).toBe('open');
    expect(c.verdictLines(c.split.req[8]!).at(-1)?.data.reason).toMatch(
      /^passed on by unit docs-gate: /,
    );
    // Причина отпуска — слова судьи ревью, без обёртки `n/a (…) confirmed by review <шаг>`.
    expect(c.verdictLines(c.split.req[8]!).at(-1)?.data.reason).not.toContain(
      'confirmed by review',
    );
    expect(c.verdictLines(c.split.req[8]!).at(-1)?.data.reason).not.toContain('n/a (');
    expect(openInScope(c.task.state, c.scopeOf('core'))).toEqual(
      expect.arrayContaining(['R2', 'R4']),
    );
    c.task.close();
  });

  it("the new holder's brief names who passed the requirement on and why; its review brief asks to confirm", async () => {
    const c = await stand();
    await c.releaseDocs();
    const fix = await briefText(c.task, c.split.units.core, STEP);
    const row = fix.split('\n').find((l) => l.includes(c.split.req[2]!))!;
    expect(row).toContain('(passed on by unit docs-gate:');
    expect(row).toContain('Owned by unit core-archive');
    expect(fix).toContain(PASSED_NOTE);
    const review = await briefText(c.task, c.split.units.core, REVIEW);
    expect(review).toContain('Confirm in confirmations[]');
    expect(review).not.toContain(PASSED_NOTE);
    c.task.close();
  });

  it('the passed-on row alone asks the review to confirm (every other row already has a verdict)', async () => {
    const c = await stand();
    await c.releaseDocs();
    // Каждому требованию зоны core-archive, кроме R2, записан вердикт: подтверждения просит только R2.
    for (const n of [1, 3, 4]) c.coveredBy('core', n);
    c.task.append({
      kind: 'requirement.verdict',
      actor: 'core',
      data: {
        requirementId: c.split.req[2]!,
        verdict: 'open',
        evidence: [],
        reason: 'seeded',
        decisionSeq: c.task.state.seq,
      },
    });
    const lines = c.lines();
    const scope = unitRequirementScope(c.task.state, lines, c.split.units.core);
    expect(briefOf(lines, 'review', scope)).not.toContain('Confirm in confirmations[]');
    const passed = new Map([[c.split.req[2]!, { by: 'docs-gate', reason: 'not mine', seq: 1 }]]);
    expect(briefOf(lines, 'review', scope, passed)).toContain('Confirm in confirmations[]');
    c.task.close();
  });

  it('a moved row alone asks the review to confirm (G1); so does a row the judge left awaiting its confirmation (G2b)', async () => {
    const c = await stand();
    await c.releaseDocs();
    for (const n of [1, 3, 4]) c.coveredBy('core', n);
    const verdict = (n: number, v: 'open' | 'covered') =>
      c.task.append({
        kind: 'requirement.verdict',
        actor: 'core',
        data: {
          requirementId: c.split.req[n]!,
          verdict: v,
          evidence: [],
          reason: 'seeded',
          decisionSeq: c.task.state.seq,
        },
      });
    verdict(2, 'open');
    const scope = () =>
      unitRequirementScope(c.task.state, c.lines(), c.split.units.core) as ReadonlySet<string>;
    const none = briefOf(c.lines(), 'review', scope());
    expect(none).not.toContain('Confirm in confirmations[]');
    // Только переход: подтверждения просит именно он, заметки «передано» нет.
    const moved = new Map([[c.split.req[2]!, { by: 'web', from: 'api', files: 'a.ts' }]]);
    const withMove = briefOf(c.lines(), 'review', scope(), new Map(), moved);
    expect(withMove).toContain('Confirm in confirmations[]');
    expect(withMove).not.toContain(PASSED_NOTE);
    // Только «ждёт подтверждения» судьи: запись о решении с `pendingConfirm` у R2.
    c.task.append({
      kind: 'decision',
      actor: 'core',
      stepId: seedStep(c.task, c.split.units.core, 'review'),
      data: {
        decisionId: '01920000-0000-7000-8000-00000000d0aa',
        class: 'requirements',
        inputs: [],
        facts: [],
        numbers: {},
        reasons: [],
        output: {
          requirements: [
            {
              id: c.split.req[2],
              ordinal: 2,
              verdict: 'open',
              evidence: [],
              reason: 'evidence is in',
              pendingConfirm: true,
            },
          ],
        },
      } as never,
    });
    const awaiting = briefOf(c.lines(), 'review', scope());
    expect(awaiting).toContain('Confirm in confirmations[]');
    expect(awaiting).toContain('(awaiting your confirmation)');
    c.task.close();
  });

  it("the new holder's work step claiming n/a does not close it: R2 stays open, core-archive still holds it", async () => {
    const c = await stand();
    await c.releaseDocs();
    await stepOf(
      c.task,
      c.split.units.core,
      { requirements: [na(c.split.req[2]!, 'the docs unit says it is not theirs')] },
      STEP,
    );
    expect(c.verdictOf(2)).toBe('open');
    expect(c.verdictLines(c.split.req[2]!).map((l) => l.data.verdict)).not.toContain('n/a');
    expect(c.scopeOf('core')?.has(c.split.req[2]!)).toBe(true);
    c.task.close();
  });

  it("the new holder's review n/a is a release again: no n/a line, and the integration review is red naming R2", async () => {
    const c = await stand();
    await c.releaseDocs();
    await stepOf(c.task, c.split.units.core, {
      requirements: [na(c.split.req[2]!, 'the integration gate judges it')],
    });
    expect(c.verdictOf(2)).toBe('open');
    expect(c.verdictLines(c.split.req[2]!).map((l) => l.data.verdict)).not.toContain('n/a');
    // Ревью интеграции строку R2 опровергает: держит её теперь оно, и она открыта.
    const { out } = await stepOf(c.task, c.split.units.integration, {
      confirmations: confirmRequestRows(c.task, c.split.units.integration, {
        refute: [c.split.req[2]!],
      }),
    });
    expect(out.verdict).toMatchObject({
      ok: false,
      stop: 'step',
      code: 'integration-requirements-open',
    });
    expect('reason' in out.verdict ? out.verdict.reason : '').toContain('R2');
    c.task.close();
  });

  it('the last holder (the integration review) releasing R2 settles it n/a and the step is green', async () => {
    const c = await stand();
    await c.releaseDocs();
    await stepOf(c.task, c.split.units.core, {
      requirements: [na(c.split.req[2]!, 'the integration gate judges it')],
    });
    const { out } = await stepOf(c.task, c.split.units.integration, {
      requirements: [na(c.split.req[2]!, 'the combined tree cannot meet it')],
    });
    expect(out.verdict).toEqual({ ok: true });
    expect(c.verdictOf(2)).toBe('n/a');
    c.task.close();
  });

  it('parallel sharers: api-archive releasing R12 while cli-archive holds it covered keeps it covered, no open line is written', async () => {
    const c = await stand({ sharedR12: true });
    c.coveredBy('cli', 12);
    const before = c.verdictLines(c.split.req[12]!).length;
    await stepOf(c.task, c.split.units.api, {
      requirements: [na(c.split.req[12]!, 'the cli unit owns it')],
    });
    expect(c.verdictOf(12)).toBe('covered');
    expect(c.verdictLines(c.split.req[12]!)).toHaveLength(before);
    c.task.close();
  });

  it('an integration piece sharing R12: its review n/a hands R12 back to cli-archive and is not red', async () => {
    const c = await stand({ integrationPiece: [12] });
    expect(c.scopeOf('cli')?.has(c.split.req[12]!)).toBe(false);
    const { out } = await stepOf(c.task, c.split.units.integration, {
      requirements: [na(c.split.req[12]!, 'cli owns it')],
    });
    expect(out.verdict).toEqual({ ok: true });
    expect(c.verdictOf(12)).toBe('open');
    expect(c.scopeOf('cli')?.has(c.split.req[12]!)).toBe(true);
    c.task.close();
  });
});
