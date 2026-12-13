import { describe, expect, it } from 'vitest';
import { seedBeM01Split, type PieceKey } from '../../conductor/gates/__fixtures__/be-m-01-split.ts';
import { FIRST_ROUND, openFresh } from '../../journal/__fixtures__/journal-harness.ts';
import type { LiveTask } from '../../journal/resume.ts';
import { newId } from '../../lib/ids/uuidv7.ts';
import { fixBriefText, siblingFindingsLine, type Finding } from './fix-brief.ts';

/**
 * Бриф правки единицы деления не везёт замечания по файлам соседей (настоящий прогон этапа 13
 * be-m-01): ревью U1 нашло `schema/openapi.yaml` (U2) и миграцию 0004 (U3), правка U1 получила их в
 * брифе и чинила чужие файлы. Деление и пути — дословно из прогона (`be-m-01-split.ts`), строки
 * журнала — настоящие, свёртка — живая задача.
 */

const FINDINGS: Finding[] = [
  {
    file: 'schema/openapi.yaml',
    line: 134,
    severity: 'blocking',
    text: 'updatedAt still required',
  },
  { file: 'internal/items/item.go', line: 18, severity: 'blocking', text: 'field still there' },
  {
    file: 'migrations/0004_drop_items_updated_at.up.sql',
    line: 1,
    severity: 'major',
    text: 'no migration drops the column',
  },
  { file: 'migrations/0001_create_items.up.sql', line: 7, severity: 'minor', text: 'column' },
];

function step(task: LiveTask, unitId: string, stepKind: string): string {
  const stepId = newId();
  task.append({
    kind: 'step.started',
    actor: 'core',
    unitId,
    stepId,
    data: {
      stepId,
      unitId,
      stepKind,
      budgetMs: 600_000,
      ...FIRST_ROUND,
      stepDefId: stepKind,
    },
  });
  task.append({
    kind: 'step.transition',
    actor: 'core',
    stepId,
    data: { stepId, event: 'start', from: 'queued', to: 'running' },
  });
  return stepId;
}

function reviewDone(task: LiveTask, unitId: string): void {
  const stepId = step(task, unitId, 'review');
  task.append({
    kind: 'step.claimed',
    actor: 'core',
    stepId,
    data: {
      stepId,
      sessionId: newId(),
      claim: { stepId, outcome: 'done', requirements: [], summary: 'r', findings: FINDINGS },
    },
  });
  task.append({
    kind: 'step.transition',
    actor: 'core',
    stepId,
    data: { stepId, event: 'checked-green', from: 'checking', to: 'done' },
  });
}

async function briefOf(key: PieceKey): Promise<string | null> {
  const { task } = await openFresh();
  const split = seedBeM01Split(task);
  reviewDone(task, split.units[key]);
  const fix = step(task, split.units[key], 'fix');
  const text = fixBriefText(task.state, split.units[key], fix);
  task.close();
  return text;
}

describe('fix brief of a split unit (be-m-01 siblings)', () => {
  it('U1 fix: findings on U2/U3 files leave the brief, only counted as theirs; its own and a no-owner file stay', async () => {
    expect(await briefOf('U1')).toBe(
      [
        'Review findings to fix (2):',
        '1. `internal/items/item.go:18` [blocking] — field still there',
        '2. `migrations/0001_create_items.up.sql:7` [minor] — column',
        siblingFindingsLine(2),
      ].join('\n'),
    );
  });

  it('the integration unit fix keeps every finding and gets no sibling line', async () => {
    const text = await briefOf('U4');
    expect(text).toMatch(/^Review findings to fix \(4\):/);
    expect(text).toContain('`schema/openapi.yaml:134`');
    expect(text).not.toContain('other units of this split');
  });
});
