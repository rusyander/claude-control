import type { StepDef } from '@agentdeck/contracts/core/scenario';
import { describe, expect, it } from 'vitest';
import { seedBeM01Split } from '../../conductor/gates/__fixtures__/be-m-01-split.ts';
import { confirmRequestRows } from '../../conductor/requirements/__fixtures__/confirm-rows.ts';
import { bindingOf } from '../../conductor/model-tools/binding.ts';
import { handleModelTool } from '../../conductor/model-tools/model-tools.ts';
import { seedSession, toolDeps } from '../../conductor/model-tools/__fixtures__/seed.ts';
import type { StepCtx } from '../../conductor/run/run.types.ts';
import { MINI_SCENARIO, openFresh } from '../../journal/__fixtures__/journal-harness.ts';
import type { LiveTask } from '../../journal/resume.ts';
import type { ConductorWiringDeps } from './conductor-wiring.types.ts';
import { integrationOpenReason, requirementsHooks } from './requirements.ts';

/**
 * D5 (настоящий прогон этапа 13 ts-l-02): требование, которое держит только единица интеграции
 * (кусок интеграции в плане), ревью интеграции оставило открытым — шаг сдан «claimed: gates
 * green», задача кончилась `done`. Ворота шага только пишутся в журнал, держит публикация, а у
 * интеграции своей публикации нет. Дорога настоящая: `step_done` ревью через инструмент модели,
 * затем `postStep` крючка требований (суд, строки решения, вердикт шага).
 *
 * @covers bootstrap/conductor-wiring/requirements.ts
 */

const REVIEW: StepDef = {
  ...(MINI_SCENARIO.steps[0] as StepDef),
  id: 'integration-review',
  kind: 'review',
};
const WHOLE =
  'The combined tree passes the contract test internal/httpapi/contract_test.go with every unit merged.';

type StepDone = Record<string, unknown>;

async function reviewOf(task: LiveTask, unitId: string, fields: StepDone, def = REVIEW) {
  const s = seedSession(task, { stepKind: def.kind, unitId });
  const bound = bindingOf(task, s.sessionId);
  if (!('binding' in bound)) throw new Error(bound.reason);
  const deps = toolDeps();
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
  expect(reply).toMatchObject({ ok: true });
  const wiring = {
    registry: {
      live: (id: string) => (id === task.taskId ? task : undefined),
      mask: (text: string) => ({ text: text.replaceAll('updatedAt', '[masked]') }),
    },
    verifier: { verify: { records: deps.records, evidence: deps.evidence } },
    note: () => undefined,
  } as unknown as ConductorWiringDeps;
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
  return requirementsHooks(wiring).postStep!(ctx, null);
}

async function stand() {
  const { task } = await openFresh();
  const split = seedBeM01Split(task, { whole: WHOLE });
  return { task, split, whole: split.whole! };
}

describe('D5: the integration review holds the requirements only the integration judges', () => {
  it('the integration review refutes the integration-only requirement → the step is red naming R4; work-held open R1–R3 are not named', async () => {
    const { task, split, whole } = await stand();
    const out = await reviewOf(task, split.units.U4, {
      confirmations: [
        {
          target: { kind: 'requirement', id: whole },
          verdict: 'refuted',
          reason: 'contract_test.go still expects updatedAt',
        },
      ],
    });
    expect(out.verdict).toMatchObject({
      ok: false,
      stop: 'step',
      code: 'integration-requirements-open',
    });
    const reason = 'reason' in out.verdict ? out.verdict.reason : '';
    expect(reason).toContain('R4');
    for (const held of ['R1 ', 'R2 ', 'R3 ']) expect(reason).not.toContain(held);
    task.close();
  });

  it('the integration review says nothing about the requirement → the step_done itself is refused naming R4 (G2b), no step is closed', async () => {
    const { task, split } = await stand();
    const s = seedSession(task, { stepKind: 'review', unitId: split.units.U4 });
    const bound = bindingOf(task, s.sessionId);
    if (!('binding' in bound)) throw new Error(bound.reason);
    const reply = await handleModelTool(
      task,
      bound.binding,
      'step_done',
      {
        stepId: s.stepId,
        outcome: 'done',
        requirements: [],
        summary: 'review',
        findings: [],
        requirementsReview: { complete: true, added: [] },
      },
      toolDeps(),
    );
    expect(reply).toMatchObject({ ok: false, code: 'invalid' });
    expect(JSON.stringify(reply)).toMatch(/confirmations[\s\S]*R4 /);
    task.close();
  });

  it('the integration review refutes the requirement with a reason → the step is red naming R4: open', async () => {
    const { task, split, whole } = await stand();
    const out = await reviewOf(task, split.units.U4, {
      confirmations: [
        { target: { kind: 'requirement', id: whole }, verdict: 'refuted', reason: 'not met' },
      ],
    });
    expect(out.verdict).toMatchObject({ ok: false, code: 'integration-requirements-open' });
    const reason = 'reason' in out.verdict ? out.verdict.reason : '';
    expect(reason).toMatch(/R4 \S+: open/);
    task.close();
  });

  it('the integration review confirms the requirement met → green', async () => {
    const { task, split, whole } = await stand();
    const out = await reviewOf(task, split.units.U4, {
      confirmations: [
        {
          target: { kind: 'requirement', id: whole },
          verdict: 'confirmed',
          reason: 'contract_test.go passes on the combined tree',
        },
      ],
    });
    expect(out.verdict).toEqual({ ok: true });
    task.close();
  });

  it("the court's reason text reaches the red verdict only through the mask", async () => {
    const { task, split, whole } = await stand();
    const out = await reviewOf(task, split.units.U4, {
      confirmations: [
        {
          target: { kind: 'requirement', id: whole },
          verdict: 'refuted',
          reason: 'contract_test.go still expects updatedAt',
        },
      ],
    });
    const reason = 'reason' in out.verdict ? out.verdict.reason : '';
    expect(reason).toContain('[masked]');
    expect(reason).not.toContain('updatedAt');
    task.close();
  });

  it('the red reason names at most five requirements, the rest are counted', () => {
    const unheld = [1, 2, 3, 4, 5, 6, 7].map((n) => ({
      id: `id${n}`,
      ordinal: n,
      verdict: 'open' as const,
    }));
    const reason = integrationOpenReason(unheld, [], (t) => t);
    expect(reason).toContain('R5 id5: open');
    expect(reason).not.toContain('R6 ');
    expect(reason).toContain('and 2 more — no work unit holds them');
  });

  it('a single open requirement is named «it»; the judge text goes through the mask cut to 200 characters, never longer', () => {
    const masked: string[] = [];
    const one = [{ id: 'id1', ordinal: 1, verdict: 'open' as const }];
    const reason = integrationOpenReason(
      one,
      [{ id: 'id1', reason: `${'a'.repeat(200)}TAIL` }],
      (t) => {
        masked.push(t);
        return `<${t.length}>`;
      },
    );
    expect(masked).toEqual(['a'.repeat(200)]);
    expect(reason).toContain('R1 id1: open (<200>)');
    expect(reason).not.toContain('TAIL');
    expect(reason).toContain('no work unit holds it, only the integration judges');
    expect(
      integrationOpenReason(
        [...one, { id: 'id2', ordinal: 2, verdict: 'open' as const }],
        [],
        (t) => t,
      ),
    ).toContain('no work unit holds them, only');
  });

  it('the integration review records n/a with a reason → green; the open work-held R1–R3 do not redden it', async () => {
    const { task, split, whole } = await stand();
    const out = await reviewOf(task, split.units.U4, {
      requirements: [
        {
          id: whole,
          state: 'n/a',
          evidence: 'The repo has no contract test step; the integration gate ran go test ./...',
        },
      ],
    });
    expect(out.verdict).toEqual({ ok: true });
    task.close();
  });

  it("a work unit's review is never held by the integration-only requirement", async () => {
    const { task, split } = await stand();
    const out = await reviewOf(task, split.units.U1, {
      confirmations: confirmRequestRows(task, split.units.U1),
    });
    expect(out.verdict).toEqual({ ok: true });
    task.close();
  });

  it('an integration step that is not the review is never held: the combined review judges after it', async () => {
    const { task, split } = await stand();
    const out = await reviewOf(task, split.units.U4, {}, { ...REVIEW, id: 'work', kind: 'work' });
    expect(out.verdict).toEqual({ ok: true });
    task.close();
  });
});
