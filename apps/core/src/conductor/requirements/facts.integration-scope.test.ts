import { describe, expect, it } from 'vitest';
import { openFresh } from '../../journal/__fixtures__/journal-harness.ts';
import { readJournalLines } from '../../journal/read-lines.ts';
import { seedBeM01Split } from '../gates/__fixtures__/be-m-01-split.ts';
import { bindingOf } from '../model-tools/binding.ts';
import { handleModelTool } from '../model-tools/model-tools.ts';
import { seedSession, toolDeps } from '../model-tools/__fixtures__/seed.ts';
import type { EvidenceReader } from '../model-tools/model-tools.types.ts';
import { postStepFacts } from './facts.ts';
import { unitRequirementScope } from './unit-scope.ts';

/**
 * Настоящий прогон этапа 13 ts-l-03 (класс be-m-01b / 001j ts-s-01): единица CLI закрыла R8
 * записью проверки своей копии; ворота единицы интеграции перечитали эту запись в СВОЕЙ копии,
 * где ключ записи не сошёлся (другое состояние установки), судья написал R8 `open` («the tree
 * moved»), и публикация CLI получила отказ на уже зелёной интеграции. Дорога настоящая: `step_done`
 * через инструмент модели, затем `postStepFacts` для привязки шага ворот интеграции. Подменён только
 * читатель ключа на текущем дереве: в копии интеграции он отвечает другим ключом — то, что видел прогон.
 *
 * @covers conductor/requirements/unit-scope.ts
 */

describe('ts-l-03: the integration gate never re-judges a requirement a work unit holds', () => {
  it("U1 covers its piece requirement with a record of its copy; the integration's facts neither judge it nor reopen it; U1 itself still reads it covered", async () => {
    const { task } = await openFresh();
    const split = seedBeM01Split(task);
    const deps = toolDeps({ 'rec-u1': 'pass' });
    const work = seedSession(task, { stepKind: 'work', unitId: split.units.U1 });
    const bound = bindingOf(task, work.sessionId);
    if (!('binding' in bound)) throw new Error(bound.reason);
    const reply = await handleModelTool(
      task,
      bound.binding,
      'step_done',
      {
        stepId: work.stepId,
        outcome: 'done',
        summary: 'work',
        requirements: [{ id: split.req.U1, state: 'covered', evidence: ['rec-u1'] }],
      },
      deps,
    );
    expect(reply).toMatchObject({ ok: true });

    // Шаг ворот интеграции: ключ записи U1 в копии интеграции другой.
    const gate = seedSession(task, { stepKind: 'gate', unitId: split.units.U4 });
    const gateBound = bindingOf(task, gate.sessionId);
    if (!('binding' in gateBound)) throw new Error(gateBound.reason);
    const base = deps.evidence!;
    const evidence: EvidenceReader = {
      ...base,
      now: async (t, b, record) =>
        b.unitId === split.units.U4
          ? { value: { key: 'other-copy-key', class: 'test-runner', closure: [''] } }
          : base.now(t, b, record),
    };
    const lines = readJournalLines(task.dir, task.taskId).lines;
    const facts = await postStepFacts(task, gateBound.binding, lines, 'integration-gate', {
      records: deps.records,
      evidence,
    });
    if (!('value' in facts)) throw new Error(JSON.stringify(facts));
    const judged = facts.value.decision.requirements.map((r) => r.id);
    expect(judged).not.toContain(split.req.U1);
    expect(facts.value.decision.requirements.filter((r) => r.verdict === 'open')).toEqual([]);
    // U1 (своя зона) свою запись читает своим ключом — покрыто.
    const own = await postStepFacts(task, bound.binding, lines, 'final', {
      records: deps.records,
      evidence,
    });
    if (!('value' in own)) throw new Error(JSON.stringify(own));
    expect(own.value.decision.requirements.find((r) => r.id === split.req.U1)?.verdict).toBe(
      'covered',
    );
    // Требование остаётся в зоне U1 — его держит она одна, у интеграции его нет.
    expect(unitRequirementScope(task.state, lines, split.units.U1)?.has(split.req.U1)).toBe(true);
    expect(unitRequirementScope(task.state, lines, split.units.U4)?.has(split.req.U1)).toBe(false);
    task.close();
  });
});
