import { describe, expect, it } from 'vitest';
import { openFresh } from '../../journal/__fixtures__/journal-harness.ts';
import type { LiveTask } from '../../journal/resume.ts';
import { readJournalLines } from '../../journal/read-lines.ts';
import {
  R13_TEXT,
  R14_TEXT,
  seedBeM01Split,
  type BeM01Split,
} from '../gates/__fixtures__/be-m-01-split.ts';
import { bindingOf } from '../model-tools/binding.ts';
import { handleModelTool } from '../model-tools/model-tools.ts';
import { seedSession, toolDeps } from '../model-tools/__fixtures__/seed.ts';
import type { SessionBinding } from '../model-tools/model-tools.types.ts';
import { confirmRequestRows } from './__fixtures__/confirm-rows.ts';
import { postStepFacts } from './facts.ts';

/**
 * Настоящий прогон этапа 13 be-m-01: ревью U1 (модели Go) подняло блокирующие находки по
 * `schema/openapi.yaml` (путь U2) и извлекло работу U2/U3 новыми требованиями — U1 держалась в
 * правке и правка делала работу соседей. Дорога настоящая: `step_done` ревью через инструмент
 * модели (извлечение пишет `requirement.extracted` этого шага), затем `postStepFacts` — ворота
 * ревью (`gateFactsOf`) и суженный вход судьи требований (`unitRequirementScope`).
 */

const OWN_TEXT =
  'Memory store tests in internal/items/memory_test.go:12 no longer assert UpdatedAt.';
const BOTH_TEXT = 'Keep internal/items/item.go and schema/openapi.yaml in step on the Item fields.';
const NO_PATH_TEXT = 'Responses for items no longer carry the updatedAt field.';
const ADDED = [R13_TEXT, R14_TEXT, OWN_TEXT, BOTH_TEXT, NO_PATH_TEXT];

const FINDINGS = [
  // Путь U2 и путь U3 — чужие для U1.
  {
    file: 'schema/openapi.yaml',
    line: 134,
    severity: 'blocking',
    text: 'updatedAt still required',
  },
  {
    file: 'migrations/0004_drop_items_updated_at.up.sql',
    line: 1,
    severity: 'blocking',
    text: 'no migration drops the column',
  },
  // Свой файл, ничей файл — держат как прежде; не блокирующая по чужому — не в счёт и так.
  { file: 'internal/items/item.go', line: 18, severity: 'blocking', text: 'field still there' },
  { file: 'migrations/0001_create_items.up.sql', line: 7, severity: 'blocking', text: 'column' },
  { file: 'schema/openapi.yaml', line: 150, severity: 'minor', text: 'properties' },
];

async function reviewFacts(
  task: LiveTask,
  unitId: string,
  added: readonly string[] = ADDED,
  findings: typeof FINDINGS = FINDINGS,
) {
  const s = seedSession(task, { stepKind: 'review', unitId });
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
      summary: 'review',
      findings,
      requirementsReview: { complete: false, added: added.map((text) => ({ text })) },
      // Строки запроса единицы деления ревью подтверждает само (G2b); о них эти тесты не говорят.
      confirmations: confirmRequestRows(task, unitId),
    },
    deps,
  );
  expect(reply).toMatchObject({ ok: true });
  return { stepId: s.stepId, ...(await factsNow(task, bound.binding, deps)) };
}

/** Факты после шага по журналу на этот момент — для единицы привязки `binding`. */
async function factsNow(
  task: LiveTask,
  binding: SessionBinding,
  deps: ReturnType<typeof toolDeps>,
) {
  const lines = readJournalLines(task.dir, task.taskId).lines;
  const facts = await postStepFacts(task, binding, lines, 'review', {
    records: deps.records,
    evidence: deps.evidence!,
  });
  if (!('value' in facts)) throw new Error(JSON.stringify(facts));
  const v = facts.value;
  const textOf = (id: string): string => task.state.requirements[id]?.text ?? id;
  return {
    binding,
    deps,
    review: 'value' in v.gates.review ? v.gates.review.value : null,
    blocking: 'value' in v.gates.review ? v.gates.review.value.blocking : null,
    judged: v.input.requirements.map((r) => textOf(r.id)),
  };
}

async function stand(): Promise<{ task: LiveTask; split: BeM01Split }> {
  const { task } = await openFresh();
  return { task, split: seedBeM01Split(task) };
}

describe('split siblings: findings and requirements of a work unit (be-m-01)', () => {
  it('U1 review: blocking findings on U2/U3 files do not hold U1; its own and a no-owner file still do', async () => {
    const { task, split } = await stand();
    const facts = await reviewFacts(task, split.units.U1);
    expect(facts.blocking).toBe(2);
    task.close();
  });

  it('U1 review extracts R14 (only schema/openapi.yaml, owned by U2): out of U1 scope; own, mixed and pathless stay', async () => {
    const { task, split } = await stand();
    const { judged } = await reviewFacts(task, split.units.U1);
    expect(judged).not.toContain(R14_TEXT);
    // R13 names no path of U2/U3 (only the bare `sqlstore_test.go:15`): cautious rule keeps it.
    for (const text of [R13_TEXT, OWN_TEXT, BOTH_TEXT, NO_PATH_TEXT])
      expect(judged).toContain(text);
    task.close();
  });

  it('a later clean review of sibling U2 does not stand in for U1: U1 gates still read its own review and its 2 blocking findings', async () => {
    const { task, split } = await stand();
    const u1 = await reviewFacts(task, split.units.U1);
    const u2 = await reviewFacts(task, split.units.U2, [], []);
    expect(u2.review).toEqual({ stepId: u2.stepId, blocking: 0 });
    const again = await factsNow(task, u1.binding, u1.deps);
    expect(again.review).toEqual({ stepId: u1.stepId, blocking: 2 });
    task.close();
  });

  it('the integration unit is unaffected for findings: every blocking finding counts', async () => {
    const { task, split } = await stand();
    await reviewFacts(task, split.units.U1);
    const facts = await reviewFacts(task, split.units.U4, []);
    expect(facts.blocking).toBe(4);
    task.close();
  });

  it('D5: R14 that U1 gave away is held by U2, whose schema/openapi.yaml it names — not by U3, not by the integration', async () => {
    const { task, split } = await stand();
    await reviewFacts(task, split.units.U1);
    const u2 = (await reviewFacts(task, split.units.U2, [], [])).judged;
    expect(u2).toContain(R14_TEXT);
    // Текст называет и свой путь U1 — U1 его держит, соседу U2 оно не переходит.
    expect(u2).not.toContain(BOTH_TEXT);
    expect((await reviewFacts(task, split.units.U3, [], [])).judged).not.toContain(R14_TEXT);
    expect((await reviewFacts(task, split.units.U4, [], [])).judged).not.toContain(R14_TEXT);
    task.close();
  });
});
