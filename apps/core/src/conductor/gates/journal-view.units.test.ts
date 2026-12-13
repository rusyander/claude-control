import { describe, expect, it } from 'vitest';
import { openFresh } from '../../journal/__fixtures__/journal-harness.ts';
import type { LiveTask } from '../../journal/resume.ts';
import { readJournalLines } from '../../journal/read-lines.ts';
import { newId } from '../../lib/ids/uuidv7.ts';
import { seedSession } from '../model-tools/__fixtures__/seed.ts';
import { gateFactsOf } from './journal-view.ts';

/**
 * Ворота судятся по фактам СВОЕЙ единицы (настоящий прогон этапа 13 be-m-01): части деления идут
 * параллельно, и последнее по журналу ревью соседа подменяло своё — чистое ревью U2 открывало
 * ворота U1 при её блокирующей находке, подтверждение ворот соседом засчитывалось U1, а запись
 * проверки соседа (его дерево) судилась как «зелёная на старом дереве». Строки журнала — настоящие,
 * как их пишет ядро; прогон ядра без шага (`stepId: null`) — общий для всех единиц.
 */

function checkRun(task: LiveTask, checkId: string, stepId: string | null, recordId: string): void {
  const checkRunId = newId();
  task.append({
    kind: 'check.requested',
    actor: 'core',
    data: {
      checkRunId,
      checkId,
      unit: '.',
      key: null,
      grade: 'unit',
      origin: 'core',
      road: stepId ? 'model-tool' : 'conductor',
      stepId,
    },
  });
  task.append({ kind: 'check.recorded', actor: 'core', data: { checkRunId, recordId } });
}

function review(
  task: LiveTask,
  unitId: string,
  findings: { file: string; line: number; severity: 'blocking' | 'minor'; text: string }[],
  confirmed: number[],
): string {
  const s = seedSession(task, { stepKind: 'review', unitId });
  task.append({
    kind: 'step.claimed',
    actor: 'core',
    stepId: s.stepId,
    data: {
      stepId: s.stepId,
      sessionId: s.sessionId,
      claim: {
        stepId: s.stepId,
        outcome: 'done',
        requirements: [],
        summary: 'reviewed',
        findings,
        confirmations: confirmed.map((index) => ({
          target: { kind: 'gate' as const, stepDefId: 'final', index },
          verdict: 'confirmed' as const,
          reason: 'ok',
        })),
      },
    },
  });
  return s.stepId;
}

describe('gateFactsOf — the judged unit only', () => {
  it('a later sibling review, its gate confirmation and its check record do not stand in for this unit; a step-less core run is shared', async () => {
    const { task } = await openFresh();
    const u1 = seedSession(task, { stepKind: 'work' });
    const u2 = seedSession(task, { stepKind: 'work' });
    checkRun(task, 'tests', u1.stepId, 'rec-u1');
    checkRun(task, 'tests', u2.stepId, 'rec-u2');
    checkRun(task, 'lint', null, 'rec-core');
    const r1 = review(
      task,
      u1.unitId,
      [{ file: 'a.ts', line: 1, severity: 'blocking', text: 'own' }],
      [1],
    );
    const r2 = review(task, u2.unitId, [], [0]);
    const lines = readJournalLines(task.dir, task.taskId).lines;

    expect(gateFactsOf(lines, 'final', {}, u1.unitId)).toEqual({
      review: { stepId: r1, blocking: 1 },
      confirmations: { 1: 'confirmed' },
      latestRecords: { tests: 'rec-u1', lint: 'rec-core' },
    });
    expect(gateFactsOf(lines, 'final', {}, u2.unitId)).toEqual({
      review: { stepId: r2, blocking: 0 },
      confirmations: { 0: 'confirmed' },
      latestRecords: { tests: 'rec-u2', lint: 'rec-core' },
    });
    // Без единицы — весь журнал, как у задачи без деления: последнее ревью и последняя запись.
    expect(gateFactsOf(lines, 'final')).toEqual({
      review: { stepId: r2, blocking: 0 },
      confirmations: { 0: 'confirmed', 1: 'confirmed' },
      latestRecords: { tests: 'rec-u2', lint: 'rec-core' },
    });
    task.close();
  });
});
