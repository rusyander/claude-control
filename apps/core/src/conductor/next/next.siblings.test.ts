import { describe, expect, it } from 'vitest';
import { CREATED, FIRST_ROUND, openFresh } from '../../journal/__fixtures__/journal-harness.ts';
import type { LiveTask } from '../../journal/resume.ts';
import { newId } from '../../lib/ids/uuidv7.ts';
import { seedBeM01Split } from '../gates/__fixtures__/be-m-01-split.ts';
import { presetOf } from '../scenario/presets.ts';
import { decideNext } from './next.ts';

/**
 * Настоящий прогон этапа 13 be-m-01: ревью U1 (модели Go) нашло «блокирующее» только в файлах
 * соседних единиц — контракт U2 и миграция U3, — и `decideNext` повёл U1 в правку, которая
 * сделала их работу. Теперь правка пропускается как после чистого ревью: находки по путям соседей
 * единицу не держат. Своя блокирующая находка — по-прежнему правка.
 */

const FEATURE = presetOf({ id: 'feature', version: 1 })!;
type Finding = { file: string; line: number; severity: string; text: string };

const SIBLING_ONLY: Finding[] = [
  {
    file: 'schema/openapi.yaml',
    line: 134,
    severity: 'blocking',
    text: 'updatedAt still required',
  },
  {
    file: 'migrations/0004_drop_items_updated_at.down.sql',
    line: 1,
    severity: 'blocking',
    text: 'down must re-add the column',
  },
];

/** Шаг сценария единицы до `done` — теми строками, какими их пишет ядро; ревью — с находками. */
function doneStep(task: LiveTask, unitId: string, defId: string, findings?: Finding[]): void {
  const stepId = newId();
  const kind = FEATURE.steps.find((s) => s.id === defId)!.kind;
  task.append({
    kind: 'step.started',
    actor: 'core',
    unitId,
    stepId,
    data: { stepId, unitId, stepKind: kind, budgetMs: 600_000, ...FIRST_ROUND, stepDefId: defId },
  });
  const move = (event: string, from: string, to: string) =>
    task.append({
      kind: 'step.transition',
      actor: 'core',
      stepId,
      data: { stepId, event, from, to } as never,
    });
  move('start', 'queued', 'running');
  if (findings)
    task.append({
      kind: 'step.claimed',
      actor: 'core',
      stepId,
      data: {
        stepId,
        sessionId: newId(),
        claim: { stepId, outcome: 'done', requirements: [], summary: 'review', findings } as never,
      },
    });
  move('check', 'running', 'checking');
  move('checked-green', 'checking', 'done');
}

async function fixAction(unit: 'U1' | 'U4', findings: Finding[]) {
  const { task } = await openFresh();
  task.append({ kind: 'task.created', actor: 'core', data: CREATED });
  task.append({
    kind: 'task.transition',
    actor: 'core',
    data: { taskId: task.taskId, event: 'launch', from: 'draft', to: 'running' },
  });
  const split = seedBeM01Split(task);
  const unitId = split.units[unit];
  task.append({
    kind: 'unit.transition',
    actor: 'core',
    unitId,
    data: { unitId, event: 'start', from: 'planned', to: 'running' },
  });
  for (const def of ['intake', 'plan', 'work']) doneStep(task, unitId, def);
  doneStep(task, unitId, 'review', findings);
  const action = decideNext({
    state: task.state,
    scenario: FEATURE,
    workNowMs: 0,
    live: {},
  }).action;
  task.close();
  return action;
}

describe('split siblings: the fix step after a review (be-m-01)', () => {
  it('U1: blocking findings only on U2/U3 files → fix skipped as a clean review', async () => {
    expect(await fixAction('U1', SIBLING_ONLY)).toMatchObject({
      kind: 'skip-step',
      stepDefId: 'fix',
      reason: expect.stringContaining('has no blocking findings'),
    });
  });

  it('U1: one blocking finding on its own file → fix starts as before', async () => {
    const own = { file: 'internal/items/item.go', line: 18, severity: 'blocking', text: 'field' };
    expect(await fixAction('U1', [...SIBLING_ONLY, own])).toMatchObject({
      kind: 'start-step',
      stepDefId: 'fix',
    });
  });
});
