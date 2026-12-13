import type { JournalLine, RequirementVerdict } from '@agentdeck/contracts/core/journal';
import { describe, expect, it } from 'vitest';
import { openFresh } from '../../journal/__fixtures__/journal-harness.ts';
import { readJournalLines } from '../../journal/read-lines.ts';
import type { LiveTask } from '../../journal/resume.ts';
import { seedPlanSplit } from '../gates/__fixtures__/plan-split.ts';
import { NAMES, seedTsL03Run, U1_ERRORS, U2_HANDLER } from '../gates/__fixtures__/ts-l-03-2511.ts';
import { seedTsL04Run, STATEMENT } from '../gates/__fixtures__/ts-l-04-2511.ts';
import { seedStep } from '../gates/__fixtures__/ts-l-03-split.ts';
import { detectMoves } from './moves-detect.ts';
import { movedTo, movesOf, moveReason, type Move } from './moves.ts';
import { unitRequirementScope } from './unit-scope.ts';

/**
 * Переходы требований (G1) на настоящих строках журнала двух прогонов этапа 13 от 25.11: единица,
 * изменившая пути держателя после вердикта, переводит требование к себе (держатель раньше неё) или
 * в «ничьё» (параллельный); интеграция, позже идущий держатель, снятое и открытое — не переходят.
 *
 * @covers conductor/requirements/moves-detect.ts
 * @covers conductor/requirements/moves.ts
 */

const linesOf = (task: LiveTask): JournalLine[] => readJournalLines(task.dir, task.taskId).lines;

function settle(task: LiveTask, id: string, verdict: RequirementVerdict, stepId?: string): void {
  task.append({
    kind: 'requirement.verdict',
    actor: verdict === 'waived' ? 'human:panel' : 'core',
    ...(stepId ? { stepId } : {}),
    data: {
      requirementId: id,
      verdict,
      evidence: [],
      reason: 'seeded',
      decisionSeq: task.state.seq,
    },
  });
}

/** Строка решения `requirements` шага единицы с переходами в выводе — как пишет крючок требований. */
function journalMoves(task: LiveTask, stepId: string, moved: Move[]): void {
  task.append({
    kind: 'decision',
    actor: 'core',
    stepId,
    data: {
      decisionId: '01920000-0000-7000-8000-00000000d001',
      class: 'requirements',
      inputs: [],
      facts: [],
      numbers: {},
      reasons: [],
      output: { requirements: [], moved },
    } as never,
  });
}

async function l03() {
  const { task } = await openFresh();
  const run = seedTsL03Run(task);
  const detect = (unit: keyof typeof run.units, changed: string[]) =>
    detectMoves(task.state, linesOf(task), run.units[unit], changed);
  return { task, run, detect };
}

describe('detectMoves (ts-l-03)', () => {
  it("a later unit changing a holder's owned file moves the settled requirement to it, naming holder and files", async () => {
    const { task, run, detect } = await l03();
    settle(task, run.req[2]!, 'covered');
    expect(detect('u4', [U1_ERRORS])).toEqual([
      expect.objectContaining({
        id: run.req[2],
        from: [run.units.u1],
        to: run.units.u4,
        by: run.units.u4,
        files: [U1_ERRORS],
        at: linesOf(task).at(-1)!.seq,
      }),
    ]);
    task.close();
  });

  it('a parallel unit touching the holder moves it to nobody (to: null)', async () => {
    const { task, run, detect } = await l03();
    settle(task, run.req[5]!, 'covered');
    const moved = detect('u3', [U2_HANDLER]);
    expect(moved).toHaveLength(1);
    expect(moved[0]).toMatchObject({ id: run.req[5], to: null, from: [run.units.u2] });
    task.close();
  });

  it('an n/a verdict moves too: the release rested on the old tree', async () => {
    const { task, run, detect } = await l03();
    settle(task, run.req[2]!, 'n/a');
    expect(detect('u4', [U1_ERRORS]).map((m) => m.id)).toEqual([run.req[2]]);
    task.close();
  });

  it('open, unknown and waived requirements, an untouched holder and the integration mover never move', async () => {
    const { task, run, detect } = await l03();
    settle(task, run.req[1]!, 'open');
    settle(task, run.req[2]!, 'waived');
    settle(task, run.req[3]!, 'covered');
    expect(detect('u4', [U1_ERRORS]).map((m) => m.id)).not.toContain(run.req[1]);
    expect(detect('u4', [U1_ERRORS]).map((m) => m.id)).not.toContain(run.req[2]);
    expect(detect('u4', ['packages/core-lib/src/other.ts'])).toEqual([]);
    expect(detect('integration', [U1_ERRORS, U2_HANDLER])).toEqual([]);
    expect(detect('u4', [])).toEqual([]);
    task.close();
  });

  it('after the move the requirement is open and held by the mover: nothing is detected again', async () => {
    const { task, run, detect } = await l03();
    settle(task, run.req[2]!, 'covered');
    const [move] = detect('u4', [U1_ERRORS]);
    const step = seedStep(task, run.units.u4, 'work');
    journalMoves(task, step, [move!]);
    settle(task, run.req[2]!, 'open', step);
    expect(detect('u4', [U1_ERRORS])).toEqual([]);
    expect(detect('u1', [U1_ERRORS])).toEqual([]);
    task.close();
  });
});

describe('detectMoves (ts-l-04: a piece of role integrate holds every row)', () => {
  async function l04() {
    const { task } = await openFresh();
    const run = seedTsL04Run(task);
    return {
      task,
      run,
      detect: (unit: keyof typeof run.units, changed: string[]) =>
        detectMoves(task.state, linesOf(task), run.units[unit], changed),
    };
  }

  it("gate (after core) changing core's file moves the row it shares with core to gate", async () => {
    const { task, run, detect } = await l04();
    settle(task, run.req[1]!, 'covered');
    expect(detect('gate', [STATEMENT])).toEqual([
      expect.objectContaining({ id: run.req[1], from: [run.units.core], to: run.units.gate }),
    ]);
    task.close();
  });

  it('core changing its own file never moves a row because gate owns every package path', async () => {
    const { task, run, detect } = await l04();
    settle(task, run.req[1]!, 'covered');
    expect(detect('core', [STATEMENT])).toEqual([]);
    task.close();
  });
});

describe('detectMoves: files are capped', () => {
  it('names at most 20 files of the holder', async () => {
    const { task } = await openFresh();
    const run = seedPlanSplit(task, {
      requests: ['r1'],
      pieces: [
        { key: 'core', name: 'core', ownedPaths: ['pkg/**'], acRefs: [1], after: [] },
        { key: 'docs', name: 'docs', ownedPaths: ['docs/**'], acRefs: [], after: ['core'] },
      ],
    });
    settle(task, run.req[1]!, 'covered');
    const changed = Array.from({ length: 25 }, (_, i) => `pkg/f${i}.ts`);
    const [move] = detectMoves(task.state, linesOf(task), run.units.docs!, changed);
    expect(move?.files).toEqual(changed.slice(0, 20));
    task.close();
  });
});

describe('moves read back from the journal', () => {
  it('movesOf keeps the latest move per requirement; movedTo names units and the reason says who changed what', async () => {
    const { task, run, detect } = await l03();
    settle(task, run.req[2]!, 'covered');
    const [move] = detect('u4', [U1_ERRORS]);
    const step = seedStep(task, run.units.u4, 'work');
    journalMoves(task, step, [move!]);
    const lines = linesOf(task);
    expect(movesOf(task.state, lines).get(run.req[2]!)).toMatchObject({ to: run.units.u4 });
    expect(movedTo(task.state, lines, run.units.u4).get(run.req[2]!)).toEqual({
      by: NAMES.u4,
      from: NAMES.u1,
      files: U1_ERRORS,
    });
    expect(movedTo(task.state, lines, run.units.u1).size).toBe(0);
    expect(moveReason(move!, task.state)).toBe(
      `the code this verdict rested on changed: unit ${NAMES.u4} changed ${U1_ERRORS} owned by unit ${NAMES.u1} after the verdict; re-judge on this tree`,
    );
    task.close();
  });

  it('a later move of the same requirement replaces the earlier one', async () => {
    const { task, run, detect } = await l03();
    settle(task, run.req[2]!, 'covered');
    const [first] = detect('u4', [U1_ERRORS]);
    const step = seedStep(task, run.units.u4, 'work');
    journalMoves(task, step, [first!]);
    const second = { ...first!, to: null, at: first!.at + 5 };
    journalMoves(task, step, [second]);
    expect(movesOf(task.state, linesOf(task)).get(run.req[2]!)).toMatchObject({
      to: null,
      at: first!.at + 5,
    });
    task.close();
  });

  it('a unit scope follows the move: the mover holds it, the former holder does not, and a release after the move hands it back', async () => {
    const { task, run, detect } = await l03();
    settle(task, run.req[2]!, 'covered');
    const [move] = detect('u4', [U1_ERRORS]);
    const step = seedStep(task, run.units.u4, 'work');
    journalMoves(task, step, [move!]);
    const scope = (u: keyof typeof run.units) =>
      unitRequirementScope(task.state, linesOf(task), run.units[u]);
    expect(scope('u4')?.has(run.req[2]!)).toBe(true);
    expect(scope('u1')?.has(run.req[2]!)).toBe(false);
    // Отпуск n/a изменившей единицы после перехода: она больше не держит, держать некому — интеграция.
    const review = seedStep(task, run.units.u4, 'review');
    task.append({
      kind: 'decision',
      actor: 'core',
      stepId: review,
      data: {
        decisionId: '01920000-0000-7000-8000-00000000d002',
        class: 'requirements',
        inputs: [],
        facts: [],
        numbers: {},
        reasons: [],
        output: {
          requirements: [
            { id: run.req[2], ordinal: 2, verdict: 'n/a', evidence: [], reason: 'not mine' },
          ],
        },
      } as never,
    });
    expect(scope('u4')?.has(run.req[2]!)).toBe(false);
    expect(scope('u1')?.has(run.req[2]!)).toBe(false);
    expect(scope('integration')?.has(run.req[2]!)).toBe(true);
    task.close();
  });
});
