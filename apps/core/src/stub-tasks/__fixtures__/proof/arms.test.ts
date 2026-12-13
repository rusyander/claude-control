import { describe, expect, it } from 'vitest';
import { promptCost, RELATIVE_RATES } from '../../../economy/cost.ts';
import { tempDir } from '../../../journal/__fixtures__/journal-harness.ts';
import { readJournalLines } from '../../../journal/read-lines.ts';
import { ARMS_TOKENS, OPUS, SONNET, writeArmsRun } from './arms-fixture.ts';
import { armsOf } from './arms.ts';
import { stepFactsOf } from './step-facts.ts';

/**
 * Руки выбора модели (N2) по журналу, записанному настоящим писателем, с судом ступени настоящего
 * `decideTier`: единица понижённого автора и единица потолочного — две строки с верными счётами.
 */

const REL = promptCost(ARMS_TOKENS) + ARMS_TOKENS.output * RELATIVE_RATES.output;

describe('proof arms (N2): first pass, review severity and weighted cost split by applied', () => {
  it('step facts carry applied, served model and model source from the tier row', async () => {
    const run = tempDir('arms-');
    const taskId = await writeArmsRun(run);
    const facts = stepFactsOf(readJournalLines(`${run}/task`, taskId).lines);
    const work = facts.filter((f) => f.kind === 'work');
    expect(work.map((f) => f.applied)).toEqual(['lowered', 'ceiling']);
    expect(work.map((f) => f.modelServed)).toEqual([SONNET, OPUS]);
    expect(work[0]!.model).toBe(SONNET);
    expect(work.every((f) => typeof f.modelSource === 'string')).toBe(true);
    expect(facts.filter((f) => f.kind === 'review').every((f) => f.applied === 'ceiling')).toBe(
      true,
    );
  });

  it('one lowered and one ceiling unit give two arm rows with the right counts, relCostW 6:12 against relCost 2:3', async () => {
    const run = tempDir('arms-');
    const taskId = await writeArmsRun(run);
    const rows = armsOf(readJournalLines(`${run}/task`, taskId).lines);
    expect(rows.map((r) => r.arm)).toEqual(['lowered', 'ceiling']);
    const [lowered, ceiling] = rows;
    expect(lowered).toMatchObject({
      units: 1,
      firstPassTotal: 1,
      firstPassDone: 1,
      reviewBlocking: 1,
      reviewMajor: 1,
      models: [SONNET],
    });
    expect(ceiling).toMatchObject({
      units: 1,
      firstPassTotal: 1,
      firstPassDone: 0,
      reviewBlocking: 0,
      reviewMajor: 1,
      models: [OPUS],
    });
    // Лоуэред: автор Sonnet 5.5 (2) + ревью Opus 5.5 (4); потолок: два шага автора и ревью — все Opus 5.5.
    expect(lowered!.relCost).toBeCloseTo(2 * REL, 9);
    expect(lowered!.relCostW).toBeCloseTo((2 + 4) * REL, 9);
    expect(ceiling!.relCost).toBeCloseTo(3 * REL, 9);
    expect(ceiling!.relCostW).toBeCloseTo(3 * 4 * REL, 9);
  });

  it('a journal without tier rows puts its units into the unknown arm, never into ceiling', async () => {
    const run = tempDir('arms-');
    const taskId = await writeArmsRun(run);
    const lines = readJournalLines(`${run}/task`, taskId).lines.filter(
      (l) => l.kind !== 'decision',
    );
    const rows = armsOf(lines);
    expect(rows.map((r) => [r.arm, r.units])).toEqual([['unknown', 2]]);
  });
});
