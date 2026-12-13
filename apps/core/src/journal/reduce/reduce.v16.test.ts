import { readFileSync, writeFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { newId } from '../../lib/ids/uuidv7.ts';
import { deps, openFresh } from '../__fixtures__/journal-harness.ts';
import { resume } from '../resume.ts';
import { SNAPSHOT_EVERY, snapshotPath } from '../snapshot.ts';
import { REDUCER_VERSION } from './reduce.types.ts';

/**
 * Свёртка v16 (этап 13, real6 G): требование держит причину последнего вердикта
 * (`RequirementFold.reason`) — у `open` доказательств нет, текст опровержения ревью лежит только
 * там. Снимок v15 такой причины не знает: открытие его отбрасывает и сворачивает журнал заново,
 * иначе отказ публикации по задаче, начатой до правки, называл бы голый номер требования.
 */

const REASON = 'refuted by review 01a24b10-fd66-7000-8a1f-3d7ed621c8c8: a.ts:3 still throws';
const err = (code: string) => ({
  kind: 'error' as const,
  actor: 'core',
  data: { code, detail: '' },
});

describe('reduce v16: the verdict reason survives an old snapshot', () => {
  it('pins the reducer version at 16', () => {
    expect(REDUCER_VERSION).toBe(16);
  });

  it('a v15 snapshot without the reason is refused; the journal re-folds and keeps the reason', async () => {
    const { task, dir, taskId } = await openFresh();
    const req = newId();
    task.append({
      kind: 'requirement.extracted',
      actor: 'core',
      data: { requirementId: req, ordinal: 1, text: 'a', source: 'request', stepId: null },
    });
    task.append({
      kind: 'requirement.verdict',
      actor: 'core',
      data: { requirementId: req, verdict: 'open', evidence: [], reason: REASON, decisionSeq: 2 },
    });
    for (let i = 0; i < SNAPSHOT_EVERY + 5; i += 1) task.append(err(`e${i}`));
    task.close();

    // Снимок, каким его записала бы свёртка v15: та же цепочка, версия 15, причины у требования нет.
    const snap = JSON.parse(readFileSync(snapshotPath(dir), 'utf8')) as {
      reducer: number;
      state: { reducer: number; requirements: Record<string, { reason?: string }> };
    };
    expect(snap.state.requirements[req]?.reason).toBe(REASON);
    delete snap.state.requirements[req]!.reason;
    writeFileSync(
      snapshotPath(dir),
      JSON.stringify({ ...snap, reducer: 15, state: { ...snap.state, reducer: 15 } }),
    );

    const opened = await resume(dir, taskId, deps());
    if (!opened.ok) throw new Error(opened.reason);
    expect(opened.fromSnapshot).toBeNull();
    expect(opened.task.state.requirements[req]?.reason).toBe(REASON);
    opened.task.close();
  });
});
