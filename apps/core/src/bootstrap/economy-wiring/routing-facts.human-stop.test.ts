import type { JournalLine } from '@agentdeck/contracts/core/journal';
import type { Scenario } from '@agentdeck/contracts/core/scenario';
import { describe, expect, it } from 'vitest';
import { presetStep } from '../../conductor/scenario/presets.ts';
import { BUDGET_ANSWERS } from '../../conductor/next/next.types.ts';
import { openAsk, stand, type Stand } from '../../conductor/run/__fixtures__/run-harness.ts';
import type { SessionRecord, StepRecord } from '../../journal/reduce/reduce.types.ts';
import { failureOf, tierByStep } from './routing-facts.ts';

/**
 * Остановка человеком по происхождению (F-23): ответ «остановить» на вопрос о сроке или токенах
 * шага делегата — стоп человеком, а не провал делегата, как и ответ на ожидание человека. Судится
 * настоящий цикл исполнителя на стенде и `failureOf` над записью шага, который он оставил.
 */

const ONE_MIN = 60_000;

function single(extra: Partial<Scenario['steps'][number]>): Scenario {
  const step = presetStep('work', 'work', 'Работа', []);
  return { id: 'human-stop', version: 1, title: 't', steps: [{ ...step, ...extra }] };
}

const workStep = (s: Stand): [string, StepRecord] =>
  Object.entries(s.task.state.steps).find(([, r]) => r.stepDefId === 'work')!;

/** Ответ делегата уже записан: сеанс шага и признак «ушёл делегату» подставлены, как в `routing-facts.delegated.test.ts`. */
function delegatedFailure(s: Stand) {
  const [stepId, rec] = workStep(s);
  const session = { state: 'ended', stepId, adapter: 'claude' } as unknown as SessionRecord;
  const state = { ...s.task.state, sessions: { s1: session } };
  const tiers = tierByStep([
    {
      kind: 'decision',
      stepId,
      seq: 1,
      data: { class: 'tier', output: { delegated: true }, numbers: {} },
    } as unknown as JournalLine,
  ]);
  const ended = { kind: 'step.ended', seq: 7, data: { stepId } } as unknown as JournalLine;
  return { rec, got: failureOf(state, stepId, rec, tiers, [ended]) };
}

describe('F-23: a human «stop» on the time or token question is a human stop, not the delegate failure', () => {
  it('time limit: the step failed on the human answer and the delegate is not blamed', async () => {
    const s = await stand(single({ budget: { minutes: 1 }, overBudget: 'ask' }), {
      model: { 'work:0': 'hold' },
      lang: 'en',
    });
    await s.until(() => s.port.sessions.size === 1);
    s.clock.advance(ONE_MIN + 1);
    s.run.wake();
    await s.until((t) => openAsk(t, 'budget:') !== undefined);
    await s.answer(openAsk(s.task, 'budget:')!, BUDGET_ANSWERS.stop);
    await s.until(() => workStep(s)[1].outcome === 'failed');
    const { rec, got } = delegatedFailure(s);
    expect(rec.reason).toMatch(/^budget: spent \d+ of \d+ ms, human stop$/);
    expect(got).toBeNull();
    await s.stop();
  });

  it('token budget: the same human answer is not the delegate failure', async () => {
    const s = await stand(single({ budget: { tokens: 100 }, overBudget: 'ask' }), {
      model: { 'work:0': 'hold' },
      journalSessions: true,
      lang: 'en',
    });
    await s.until(() => s.port.sessions.size === 1);
    const [stepId] = workStep(s);
    s.port.usage(stepId, { input: 90, output: 20 });
    await s.until(() => openAsk(s.task, 'budget-tok:') !== undefined);
    await s.answer(openAsk(s.task, `budget-tok:${stepId}:100`)!, BUDGET_ANSWERS.stop);
    await s.until(() => workStep(s)[1].outcome === 'failed');
    const { rec, got } = delegatedFailure(s);
    expect(rec.reason).toMatch(/^budget: spent \d+ of 100 tokens, human stop$/);
    expect(got).toBeNull();
    await s.stop();
  });
});
