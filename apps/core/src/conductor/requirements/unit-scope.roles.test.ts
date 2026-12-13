import type { JournalLine } from '@agentdeck/contracts/core/journal';
import { describe, expect, it } from 'vitest';
import { openFresh } from '../../journal/__fixtures__/journal-harness.ts';
import { readJournalLines } from '../../journal/read-lines.ts';
import { seedPlanSplit } from '../gates/__fixtures__/plan-split.ts';
import { unitRequirementScope } from './unit-scope.ts';

/**
 * Общая строка двух кусков, второй после первого (G2a, ts-l-04 этапа 13 от 25.11): исполняющий
 * кусок (`implement`, `mechanical`, роль не названа) забирает её у раннего, как прежде (ts-s-01), а
 * кусок роли `integrate` или `review` в рабочей единице держит всё, но раннего исполнителя не
 * лишает: запрос главнее плана, исполнитель держит строки, которые исполняет.
 *
 * @covers conductor/requirements/unit-scope.ts
 */

async function scopes(pieceRole: string | undefined) {
  const { task } = await openFresh();
  const run = seedPlanSplit(task, {
    requests: ['shared row', 'own row'],
    pieces: [
      { key: 'first', name: 'first', ownedPaths: ['a/**'], acRefs: [1, 2], after: [] },
      {
        key: 'second',
        name: 'second',
        ownedPaths: ['b/**'],
        ...(pieceRole ? { pieceRole, unitRole: 'implement' } : {}),
        acRefs: [1],
        after: ['first'],
      },
    ],
  });
  const lines: JournalLine[] = readJournalLines(task.dir, task.taskId).lines;
  const scope = (u: 'first' | 'second') => unitRequirementScope(task.state, lines, run.units[u]!);
  const out = {
    firstHasShared: scope('first')?.has(run.req[1]!),
    secondHasShared: scope('second')?.has(run.req[1]!),
    firstHasOwn: scope('first')?.has(run.req[2]!),
  };
  task.close();
  return out;
}

describe('a shared row goes to the later piece only when that piece executes work', () => {
  it.each(['implement', 'mechanical'])('role %s takes it from the earlier piece', async (role) => {
    expect(await scopes(role)).toEqual({
      firstHasShared: false,
      secondHasShared: true,
      firstHasOwn: true,
    });
  });

  it.each(['integrate', 'review'])(
    'role %s in a working unit holds the row beside the earlier executor',
    async (role) => {
      expect(await scopes(role)).toEqual({
        firstHasShared: true,
        secondHasShared: true,
        firstHasOwn: true,
      });
    },
  );
});
