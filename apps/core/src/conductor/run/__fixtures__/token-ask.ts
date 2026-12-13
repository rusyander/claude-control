import type { JournalLine } from '@agentdeck/contracts/core/journal';
import type { Scenario } from '@agentdeck/contracts/core/scenario';
import { dlpSecretMask } from '../../../bootstrap/secret-mask.ts';
import { readJournalLines } from '../../../journal/read-lines.ts';
import { BUDGET_ANSWERS } from '../../next/next.types.ts';
import { presetStep } from '../../scenario/presets.ts';
import { openAsk, stand, type Stand } from './run-harness.ts';

/**
 * Стенд «Продлить срок» на вопросе о токенах (точка 7) для проверок, которым нужен прежний сбой
 * (ts-s-01): настоящая маска журнала БЕЗ полей-ключей (`keyFields: {}`) возвращает журнал до исправления —
 * область продления читается как секрет, суд не находит продление и решает `extend-tokens` снова.
 * Потолок решений стенда не даёт такому циклу повиснуть.
 */

export function tokenAskScenario(): Scenario {
  const step = presetStep('work', 'work', 'Работа', []);
  return {
    id: 'econ-work',
    version: 1,
    title: 't',
    steps: [{ ...step, budget: { tokens: 100 }, overBudget: 'ask' }],
  };
}

/** Стенд с прежним журналом: настоящая маска, поля-ключи не названы. */
export function legacyMaskStand(maxDecisions: number): Promise<Stand> {
  return stand(tokenAskScenario(), {
    model: { 'work:0': 'hold' },
    journalSessions: true,
    mask: dlpSecretMask,
    keyFields: {},
    maxDecisions,
  });
}

/** Строки `decision` класса `next` с действием `kind` после строки `after`. */
export function decisionsOf(s: Stand, kind: string, after = 0): JournalLine[] {
  return readJournalLines(s.dir, s.taskId).lines.filter((l) => {
    if (l.seq <= after || l.kind !== 'decision') return false;
    const data = l.data as { class?: string; output?: { kind?: string } };
    return data.class === 'next' && data.output?.kind === kind;
  });
}

/** Шаг превысил предел (110 из 100), вопрос открыт — человек отвечает; `onAnswer` зовётся до ответа. */
export async function overLimitAndAnswer(
  s: Stand,
  onAnswer: () => void = () => {},
): Promise<{ stepId: string; answerSeq: number }> {
  await s.until(() => s.port.sessions.size === 1);
  const [stepId] = Object.entries(s.task.state.steps).find(([, r]) => r.stepDefId === 'work')!;
  s.port.usage(stepId, { input: 90, output: 20 });
  await s.until(() => openAsk(s.task, 'budget-tok:') !== undefined);
  const askId = openAsk(s.task, 'budget-tok:')!;
  onAnswer();
  await s.answer(askId, BUDGET_ANSWERS.more);
  return { stepId, answerSeq: s.task.state.seq };
}
