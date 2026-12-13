import { afterEach, describe, expect, it } from 'vitest';
import { MODEL_TOOL_DESCRIPTIONS, type StepDoneCall } from '@agentdeck/contracts/core/model-tools';
import { MINI_SCENARIO, openFresh } from '../../journal/__fixtures__/journal-harness.ts';
import { readJournalLines } from '../../journal/read-lines.ts';
import type { LiveTask } from '../../journal/resume.ts';
import { newId } from '../../lib/ids/uuidv7.ts';
import { unitView } from '../next/attempts.ts';
import { handOffNext, withHandOffs } from '../next/hand-off.ts';
import { seedSession, toolDeps } from './__fixtures__/seed.ts';
import { bindingOf } from './binding.ts';
import { HAND_OFF_OPEN } from './hand-off.ts';
import { handleModelTool } from './model-tools.ts';
import type { SessionBinding } from './model-tools.types.ts';

/**
 * `step_done` шага с открытой передачей куска (этап 18, P228): «готово» до исхода дочернего шага
 * сдало бы единицу без куска, поэтому оно отказано; а `blocked` — «родитель не может идти дальше» —
 * ждать исхода не обязан: отказ за отказом, пока дочерний шаг не кончится, держал бы его в тупике
 * (F-244). Журнал настоящий, передача записана строкой `handoff.requested`, как её пишет `hand_off`.
 */

// Каждый тест закрывает свой журнал: красное утверждение не оставляет дескриптор открытым (F-263).
const opened: LiveTask[] = [];
afterEach(() => {
  for (const t of opened.splice(0)) t.close();
});

async function stepWithOpenHandOff() {
  const { task } = await openFresh();
  opened.push(task);
  const seeded = seedSession(task, { stepKind: 'work' });
  const bound = bindingOf(task, seeded.sessionId);
  if (!('binding' in bound)) throw new Error(bound.reason);
  const b = bound.binding;
  task.append({
    kind: 'handoff.requested',
    actor: `session:${b.sessionId}`,
    unitId: b.unitId,
    stepId: b.stepId,
    sessionId: b.sessionId,
    data: {
      handOffId: newId(),
      parentStepId: b.stepId,
      unitId: b.unitId,
      defId: 'hand-off-1',
      what: 'set a',
      paths: ['src/a.ts'],
      check: 'unit-tests',
    },
  });
  return { task, b };
}

const send = (task: LiveTask, b: SessionBinding, outcome: StepDoneCall['outcome']) =>
  handleModelTool(
    task,
    b,
    'step_done',
    { stepId: b.stepId, outcome, requirements: [], summary: 'work' },
    toolDeps(),
  );

const kinds = (task: LiveTask) => readJournalLines(task.dir, task.taskId).lines.map((l) => l.kind);

describe('step_done over an open hand-off (P228, F-244)', () => {
  it('done is refused hand-off-open: no claim, the step keeps running', async () => {
    const { task, b } = await stepWithOpenHandOff();
    const reply = await send(task, b, 'done');
    expect(reply).toMatchObject({ ok: false, code: HAND_OFF_OPEN });
    expect(kinds(task)).not.toContain('step.claimed');
    expect(task.state.steps[b.stepId]?.state).toBe('running');
  });

  it('F-244 blocked is not held by the open hand-off: the parent that cannot go on is claimed', async () => {
    const { task, b } = await stepWithOpenHandOff();
    const reply = await send(task, b, 'blocked');
    expect(reply.ok).toBe(true);
    expect(kinds(task)).toContain('step.claimed');
  });

  it('F-136 after blocked the core closes the hand-off whose child has not started: cancelled, no child start', async () => {
    const { task, b } = await stepWithOpenHandOff();
    expect((await send(task, b, 'blocked')).ok).toBe(true);
    expect(task.state.steps[b.stepId]?.state).toBe('checking');
    const scenario = withHandOffs(MINI_SCENARIO, task.state);
    expect(handOffNext(task.state, scenario, unitView(task.state, b.unitId))).toMatchObject({
      kind: 'settle-hand-off',
      outcome: 'cancelled',
      childStepId: null,
    });
  });
});

describe('the hand_off tool text tells what step_done really does over an open hand-off (FP-5)', () => {
  it('it says done is refused and blocked is still accepted, as the code above does', () => {
    const text = MODEL_TOOL_DESCRIPTIONS.hand_off;
    expect(text).toContain('step_done is refused while a hand-off of this step is open');
    expect(text).toMatch(/outcome "blocked".{0,60}still accepted/s);
  });

  it('F-418 it names every refusal the handler gives: the busy one, the limits and a stopped step', () => {
    const text = MODEL_TOOL_DESCRIPTIONS.hand_off;
    expect(text).toContain('hand-off-busy');
    expect(text).toMatch(/10 hand-offs per step and 100 per task \(hand-off-limit\)/);
    expect(text).toContain('step-stopped');
  });
});

describe('core_state shows the hand-offs of the step (P228)', () => {
  it('no hand-off: an empty list; an open one: what, paths, check and state open, no child yet', async () => {
    const { task, b } = await stepWithOpenHandOff();
    const state = handleModelTool(task, b, 'core_state', {}, toolDeps());
    expect(state).toMatchObject({
      ok: true,
      result: {
        handOffs: [
          {
            what: 'set a',
            paths: ['src/a.ts'],
            check: 'unit-tests',
            state: 'open',
            childStepId: null,
            reason: null,
            parentEditsReverted: [],
          },
        ],
      },
    });
    const fresh = await openFresh();
    opened.push(fresh.task);
    const seeded = seedSession(fresh.task, { stepKind: 'work' });
    const bound = bindingOf(fresh.task, seeded.sessionId);
    if (!('binding' in bound)) throw new Error(bound.reason);
    expect(handleModelTool(fresh.task, bound.binding, 'core_state', {}, toolDeps())).toMatchObject({
      ok: true,
      result: { handOffs: [] },
    });
  });
});
