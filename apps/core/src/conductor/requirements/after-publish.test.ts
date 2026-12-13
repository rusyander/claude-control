import type { JournalLine } from '@agentdeck/contracts/core/journal';
import { describe, expect, it } from 'vitest';
import { openFresh } from '../../journal/__fixtures__/journal-harness.ts';
import { readJournalLines } from '../../journal/read-lines.ts';
import type { TaskFoldState } from '../../journal/reduce/reduce.types.ts';
import type { LiveTask } from '../../journal/resume.ts';
import {
  seedRequirementsDecision,
  seedStep,
  seedTsL03Split,
} from '../gates/__fixtures__/ts-l-03-split.ts';
import { openAfterPublish, openRequirementRows, publishedSplitUnits } from './after-publish.ts';

/** Деление без плана (зона — все требования): web сдала MR, api работает, интеграция ждёт. */
function stateOf(web = 'published'): TaskFoldState {
  const unit = (state: string, role = 'implement') => ({ state, splitId: 's', role, after: [] });
  return {
    units: {
      web: unit(web),
      api: unit('running'),
      int: unit('published', 'integrate'),
      solo: { state: 'published', splitId: null, after: [] },
    },
    splits: { s: { units: ['web', 'api', 'int'], state: 'accepted' } },
    steps: {},
    requirements: {
      a: { ordinal: 2, text: 'web.ts re-exports api', verdict: 'open' },
      b: { ordinal: 1, text: 'web.ts exports web', verdict: 'unknown' },
      c: { ordinal: 3, text: 'api.ts exports api', verdict: 'covered' },
    },
  } as unknown as TaskFoldState;
}
const line = (seq: number, kind: string, data: Record<string, unknown>) =>
  ({ seq, kind, data }) as unknown as JournalLine;
const LINES = [
  line(3, 'requirement.extracted', { requirementId: 'c' }),
  line(5, 'requirement.extracted', { requirementId: 'a' }),
  line(6, 'requirement.extracted', { requirementId: 'b' }),
  line(8, 'requirement.verdict', { requirementId: 'b', verdict: 'covered' }),
  line(9, 'requirement.verdict', { requirementId: 'b', verdict: 'open' }),
  line(11, 'requirement.verdict', { requirementId: 'a', verdict: 'covered' }),
  line(12, 'requirement.verdict', { requirementId: 'c', verdict: 'open' }),
];

describe('open requirements after publish (D5 residual): the executor input of next', () => {
  it('only work units of a split past their MR are read: not the integration, not a unit outside a split', () => {
    expect(publishedSplitUnits(stateOf())).toEqual(['web']);
    expect(publishedSplitUnits(stateOf('answering'))).toEqual(['web']);
    expect(publishedSplitUnits(stateOf('done'))).toEqual([]);
    expect(Object.keys(openAfterPublish(stateOf('ready-to-publish'), LINES))).toEqual([]);
  });

  it('labels the open and unknown requirements of the zone by ordinal; since = the last line that opened one of them (extraction or a closed verdict turned open)', () => {
    expect(openAfterPublish(stateOf(), LINES)).toEqual({
      web: { labels: ['R1', 'R2'], sinceSeq: 9 },
    });
  });

  it('a zone with nothing open is absent', () => {
    const s = stateOf();
    s.requirements['a']!.verdict = 'covered';
    s.requirements['b']!.verdict = 'n/a';
    expect(openAfterPublish(s, LINES)).toEqual({});
  });

  it('point 6 rows: number and text of the open requirements of the unit zone, by ordinal', () => {
    expect(openRequirementRows(stateOf(), LINES, 'web')).toEqual([
      { ordinal: 1, text: 'web.ts exports web' },
      { ordinal: 2, text: 'web.ts re-exports api' },
    ]);
    expect(openRequirementRows(stateOf(), LINES, 'solo')).toHaveLength(2);
  });
});

describe('P216 after publish: a hand-off reopens the earlier sharer and a green integration', () => {
  const move = (task: LiveTask, unitId: string, steps: [string, string, string][]) =>
    steps.forEach(([event, from, to]) =>
      task.append({
        kind: 'unit.transition',
        actor: 'core',
        unitId,
        data: { unitId, event, from, to } as never,
      }),
    );
  const covered = (task: LiveTask, id: string) =>
    task.append({
      kind: 'requirement.verdict',
      actor: 'core',
      data: {
        requirementId: id,
        verdict: 'covered',
        evidence: ['rec-seeded'],
        reason: 'seeded',
        decisionSeq: task.state.seq,
      },
    });
  const lines = (task: LiveTask) => readJournalLines(task.dir, task.taskId).lines;

  it('a published core-archive whose R2/R4 were passed on by docs-gate without a verdict line is owed an answer since the release, not since the extraction', async () => {
    const { task } = await openFresh();
    const split = seedTsL03Split(task);
    move(task, split.units.core, [
      ['start', 'planned', 'running'],
      ['ready', 'running', 'ready-to-publish'],
      ['published', 'ready-to-publish', 'published'],
    ]);
    for (const n of [1, 3]) covered(task, split.req[n]!);
    const release = seedRequirementsDecision(
      task,
      seedStep(task, split.units.docs, 'review'),
      [2, 4].map((n) => ({ id: split.req[n]!, ordinal: n, verdict: 'n/a' })),
    );
    expect(openAfterPublish(task.state, lines(task))).toEqual({
      [split.units.core]: { labels: ['R2', 'R4'], sinceSeq: release },
    });
    task.close();
  });

  it('a green integration holding an open integration-only requirement is owed a round; a not-green one is not read', async () => {
    const { task } = await openFresh();
    const split = seedTsL03Split(task, { integrationPiece: [12] });
    const id = split.req[12]!;
    expect(openAfterPublish(task.state, lines(task))).toEqual({});
    move(task, split.units.integration, [
      ['start', 'planned', 'running'],
      ['ready', 'running', 'ready-to-publish'],
    ]);
    const got = openAfterPublish(task.state, lines(task))[split.units.integration];
    expect(got?.labels).toEqual(['R12']);
    const extracted = lines(task).find(
      (l) =>
        l.kind === 'requirement.extracted' &&
        (l.data as { requirementId: string }).requirementId === id,
    )!;
    expect(got?.sinceSeq).toBe(extracted.seq);
    // Единица интеграции в работе: зелёного ещё нет, её судит ревью интеграции, а не хвост.
    const running = await openFresh();
    const early = seedTsL03Split(running.task, { integrationPiece: [12] });
    move(running.task, early.units.integration, [['start', 'planned', 'running']]);
    expect(openAfterPublish(running.task.state, lines(running.task))).toEqual({});
    running.task.close();
    task.close();
  });
});
