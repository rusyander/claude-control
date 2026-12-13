import { describe, expect, it } from 'vitest';
import type { StepDef } from '@agentdeck/contracts/core/scenario';
import { dlpSecretMask } from '../../bootstrap/secret-mask.ts';
import { CREATED, deps, openFresh } from '../../journal/__fixtures__/journal-harness.ts';
import { readJournalLines } from '../../journal/read-lines.ts';
import { newId } from '../../lib/ids/uuidv7.ts';
import { loginKey } from '../human/login-ask.ts';
import { PRESETS } from '../scenario/presets.ts';
import { budgetKey, roundCapKey } from './active.ts';
import { BUDGET_ANSWERS } from './next.types.ts';
import { exhaustedKey, overTokens, tokenBudgetKey } from './window.ts';

/**
 * Ключ дубля вопроса человеку живёт в журнале и находит ответ только тогда, когда доходит до диска
 * как есть. Маска журнала — настоящая (`dlpSecretMask`, её подключает загрузка). Ключ
 * `budget-tokens:<шаг>:<предел>` маска читала как пару «tokens: <секрет>» и писала
 * «budget-tokens:••••••»: свёртка не находила отвеченный вопрос, и ядро спрашивало «Продлить?»
 * снова с теми же числами — 28 вопросов на одну дочернюю задачу настоящего прогона ts-s-01, шаг
 * сдавался только в щели между вопросами, остальные сдачи получали отказ `step-not-running`.
 */

const STEP = '01a1cc1a-a222-7000-9bd1-f1a9f8e7c03e';
const UNIT = '01a1cc0e-a6d3-7000-9165-778a791b8be1';
const review = PRESETS.find((p) => p.id === 'lead')!.steps.find((s) => s.kind === 'review')!;
const asked: StepDef = { ...review, overBudget: 'ask', budget: {} };

async function journalWith(dedupes: string[], answer?: string) {
  const { task, dir, taskId } = await openFresh(undefined, deps({ mask: dlpSecretMask }));
  task.append({ kind: 'task.created', actor: 'core', data: CREATED });
  for (const dedupe of dedupes) {
    const askId = newId();
    task.append({
      kind: 'human.asked',
      actor: 'core',
      stepId: STEP,
      data: {
        askId,
        point: 7,
        source: 'budget',
        dedupe,
        question: 'Продлить?',
        options: [BUDGET_ANSWERS.more, BUDGET_ANSWERS.stop],
        defaultAction: null,
      },
    } as never);
    if (answer !== undefined)
      task.append({
        kind: 'human.answered',
        actor: 'human:panel',
        data: { askId, answer, channel: 'panel' },
      } as never);
  }
  return { task, dir, taskId };
}

describe('human point dedupe keys through the real journal mask', () => {
  it('every key shape reaches the journal verbatim', async () => {
    const keys = [
      roundCapKey(UNIT, 'review', 3),
      budgetKey(STEP, 0),
      tokenBudgetKey(STEP, 2103),
      exhaustedKey('cli-login:claude', STEP),
      exhaustedKey('api-key:endpoint:anthropic-1', STEP),
      loginKey('cli-login:claude', STEP),
      `scenario-step:${STEP}`,
      `split:${STEP}`,
      `intake:${STEP}`,
    ];
    const { task, dir, taskId } = await journalWith(keys);
    task.close();
    const written = readJournalLines(dir, taskId)
      .lines.filter((l) => l.kind === 'human.asked')
      .map((l) => (l.data as { dedupe: string }).dedupe);
    expect(written).toEqual(keys);
  });

  it('an answered token budget ask extends the limit instead of asking again', async () => {
    const { task } = await journalWith([tokenBudgetKey(STEP, 2103)], BUDGET_ANSWERS.more);
    const att = { stepId: STEP, rec: task.state.steps[STEP]! };
    expect(overTokens(task.state, asked, att, 2985, 2103)).toEqual({
      kind: 'extend-tokens',
      stepId: STEP,
      limitTokens: 4206,
    });
    task.close();
  });
});
