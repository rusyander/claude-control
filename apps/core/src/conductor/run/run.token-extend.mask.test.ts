import { describe, expect, it } from 'vitest';
import type { JournalLine } from '@agentdeck/contracts/core/journal';
import type { Scenario } from '@agentdeck/contracts/core/scenario';
import { dlpSecretMask } from '../../bootstrap/secret-mask.ts';
import { readJournalLines } from '../../journal/read-lines.ts';
import { BUDGET_ANSWERS } from '../next/next.types.ts';
import { presetStep } from '../scenario/presets.ts';
import { openAsk, stand, type Stand } from './__fixtures__/run-harness.ts';
import type { RunEconomy } from './run.types.ts';

/**
 * «Продлить срок» на точке 7 по токенам, ПО НАСТОЯЩЕЙ МАСКЕ ЖУРНАЛА (`dlpSecretMask`, её подключает
 * загрузка). Область `budget.state` `tokens:step:<id>` маска читала как пару «tokens: <секрет>» и писала
 * `tokens:••••••`: свёртка не находила продление, суд снова видел предел 84425, вопрос уже был отвечен —
 * ядро продлевало снова, без конца, и держало единственный цикл событий (ts-s-01, 23.11: 35 тыс. решений
 * за 33 минуты, остальные задачи ядра стояли). Прежний тест «G10 token budget ask» шёл по журналу без
 * маски и этого не видел. Потолок решений стенда (`maxDecisions`) не даёт красному прогону повиснуть.
 */

const CAP = 60;

function single(extra: Partial<Scenario['steps'][number]>): Scenario {
  const step = presetStep('work', 'work', 'Работа', []);
  return { id: 'econ-work', version: 1, title: 't', steps: [{ ...step, ...extra }] };
}

const lines = (s: Stand): JournalLine[] => readJournalLines(s.dir, s.taskId).lines;
const nextDecisions = (s: Stand): JournalLine[] =>
  lines(s).filter((l) => l.kind === 'decision' && (l.data as { class?: string }).class === 'next');
const extensions = (s: Stand): JournalLine[] =>
  nextDecisions(s).filter(
    (l) => (l.data as { output: { kind: string } }).output.kind === 'extend-tokens',
  );

/** Шаг превысил предел, вопрос точки 7 открыт, человек ответил «Продлить срок». */
async function extended(s: Stand, spent: { input: number; output: number }) {
  await s.until(() => s.port.sessions.size === 1);
  const [stepId] = Object.entries(s.task.state.steps).find(([, r]) => r.stepDefId === 'work')!;
  s.port.usage(stepId, spent);
  await s.until(() => openAsk(s.task, 'budget-tok:') !== undefined);
  const askId = openAsk(s.task, 'budget-tok:')!;
  await s.answer(askId, BUDGET_ANSWERS.more);
  const answerSeq = s.task.state.seq;
  return { stepId, answerSeq };
}

const settle = () => new Promise((r) => setTimeout(r, 60));

async function expectExtendedOnce(s: Stand, stepId: string, answerSeq: number, limit: number) {
  await s.until(() => s.task.state.budgets[`tokens:step:${stepId}`]?.limit === limit, 3_000);
  await settle();
  const rows = lines(s).filter((l) => l.kind === 'budget.state' && l.stepId === stepId);
  expect(rows).toHaveLength(1);
  expect((rows[0]!.data as { scope: string }).scope).toBe(`tokens:step:${stepId}`);
  expect(rows[0]!.masked).toBeUndefined();
  expect(extensions(s).filter((l) => l.seq > answerSeq)).toHaveLength(1);
  expect(nextDecisions(s).length).toBeLessThan(CAP);
  expect(s.task.state.steps[stepId]?.state).toBe('running');
}

describe('G10 token budget over the real journal mask', () => {
  it('scenario limit: «extend» writes one readable budget row, the step goes on', async () => {
    const s = await stand(single({ budget: { tokens: 100 }, overBudget: 'ask' }), {
      model: { 'work:0': 'hold' },
      journalSessions: true,
      mask: dlpSecretMask,
      maxDecisions: CAP,
    });
    const { stepId, answerSeq } = await extended(s, { input: 90, output: 20 });
    await expectExtendedOnce(s, stepId, answerSeq, 200);
    await s.stop();
  });

  it('learned limit (no scenario limit): «extend» writes one readable budget row, the step goes on', async () => {
    const economy: RunEconomy = { windows: () => [], learnedTokens: () => 100 };
    const s = await stand(single({ budget: {}, overBudget: 'ask' }), {
      model: { 'work:0': 'hold' },
      journalSessions: true,
      mask: dlpSecretMask,
      maxDecisions: CAP,
      economy,
    });
    const { stepId, answerSeq } = await extended(s, { input: 90, output: 20 });
    await expectExtendedOnce(s, stepId, answerSeq, 200);
    await s.stop();
  });
});
