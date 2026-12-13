import { describe, expect, it } from 'vitest';
import { readJournalLines } from '../../journal/read-lines.ts';
import { stand } from './__fixtures__/run-harness.ts';
import { overLimitAndAnswer, tokenAskScenario } from './__fixtures__/token-ask.ts';

/**
 * Стенд исполнителя пишет журнал через настоящую `dlpSecretMask`, если маска не названа: журнал без
 * маски скрыл сбой ts-s-01, где область бюджета читается как секрет. Доказательство: без полей-ключей
 * (`keyFields: {}`) область продления в журнале стенда замаскирована — маска настоящая, не пустая.
 */

describe('run harness journals through the real secret mask by default', () => {
  it('without keyFields the budget scope row of a default stand is masked, with the default keyFields it passes verbatim', async () => {
    const scopeAfterExtend = async (keyFields?: Record<string, never>): Promise<string> => {
      const s = await stand(tokenAskScenario(), {
        model: { 'work:0': 'hold' },
        journalSessions: true,
        maxDecisions: 8,
        ...(keyFields ? { keyFields } : {}),
      });
      const { stepId } = await overLimitAndAnswer(s);
      await s.until(
        () => readJournalLines(s.dir, s.taskId).lines.some((l) => l.kind === 'budget.state'),
        3_000,
      );
      const row = readJournalLines(s.dir, s.taskId).lines.find((l) => l.kind === 'budget.state')!;
      await s.stop();
      expect(stepId).toBeTruthy();
      return (row.data as { scope: string }).scope;
    };
    expect(await scopeAfterExtend({})).toContain('••');
    expect(await scopeAfterExtend()).toMatch(/^tokens:step:[0-9a-f-]{36}$/);
  });
});
