import type { JournalLine } from '@agentdeck/contracts/core/journal';
import { describe, expect, it } from 'vitest';
import {
  NAMES,
  seedTsL03Run,
  U1_ERRORS,
  U2_HANDLER,
} from '../../conductor/gates/__fixtures__/ts-l-03-2511.ts';
import {
  integrationOnly,
  openInScope,
  unitRequirementScope,
} from '../../conductor/requirements/index.ts';
import { openFresh } from '../../journal/__fixtures__/journal-harness.ts';
import {
  briefText,
  confirmation,
  coveredClaim,
  linesOf,
  mustStep,
  naClaim,
  REVIEW,
  verdictLines,
  WORK,
} from './__fixtures__/settled-harness.ts';

/**
 * Настоящий прогон этапа 13 ts-l-03 от 25.11: ревью U1 подтвердило R1–R4 по `errors.ts`, потом
 * работа U4 («договор плана») переименовала код — U4 судил только R12, задача кончилась `done`.
 * Дорога настоящая: `step_done` инструментом модели → `postStep` крючка → `preStep` следующего шага.
 * Требование, чей вердикт опирался на код, который позже изменила другая единица, судят заново на
 * новом дереве: оно переходит к изменившей единице (G1).
 *
 * @covers bootstrap/conductor-wiring/requirements.ts
 */

const U1_FILES = [U1_ERRORS, 'packages/core-lib/src/ledger.ts'];
const U4_EDIT = [U1_ERRORS, 'packages/core-lib/test/ledger.test.ts'];

async function stand() {
  const { task } = await openFresh();
  const run = seedTsL03Run(task);
  const R = (n: number): string => run.req[n]!;
  const lines = (): JournalLine[] => linesOf(task);
  const verdictOf = (n: number) => task.state.requirements[R(n)]!.verdict;
  const scopeOf = (unit: keyof typeof run.units) =>
    unitRequirementScope(task.state, lines(), run.units[unit]);
  const lastReason = (n: number) => verdictLines(task, R(n)).at(-1)?.data.reason ?? '';
  /** Работа и ревью единицы: «покрыто» записью, затем подтверждение каждого требования. */
  const settle = async (unit: 'u1' | 'u2', ns: number[], changed: string[]) => {
    await mustStep(
      task,
      run.units[unit],
      { requirements: ns.map((n) => coveredClaim(R(n))) },
      {
        def: WORK,
        changed,
      },
    );
    await mustStep(
      task,
      run.units[unit],
      { confirmations: ns.map((n) => confirmation(R(n), 'confirmed')) },
      { def: REVIEW, changed },
    );
  };
  const settleU1 = () => settle('u1', [1, 2, 3, 4], U1_FILES);
  const u4Edit = (changed: string[] = U4_EDIT) =>
    mustStep(task, run.units.u4, {}, { def: WORK, changed });
  /** Решение `requirements` последнего шага: что в нём записано о переходе. */
  const movedOf = (): { id: string; to: string | null; from: string[]; files: string[] }[] => {
    const decision = lines()
      .filter(
        (l) => l.kind === 'decision' && (l.data as { class: string }).class === 'requirements',
      )
      .at(-1);
    return (decision?.data as { output: { moved?: never[] } }).output.moved ?? [];
  };
  return { task, run, R, lines, verdictOf, scopeOf, lastReason, settle, settleU1, u4Edit, movedOf };
}

describe('G1 (ts-l-03): a settled requirement is re-judged after a later unit changes the code it rested on', () => {
  it('(a) U1 confirmed R2, U4 changes errors.ts → R2 open naming U4 and errors.ts; R2 is in scope(U4), not in scope(U1)', async () => {
    const c = await stand();
    await c.settleU1();
    expect(c.verdictOf(2)).toBe('covered');
    await c.u4Edit();
    expect(c.verdictOf(2)).toBe('open');
    expect(c.lastReason(2)).toContain(NAMES.u4);
    expect(c.lastReason(2)).toContain('errors.ts');
    expect(c.scopeOf('u4')?.has(c.R(2))).toBe(true);
    expect(c.scopeOf('u1')?.has(c.R(2))).toBe(false);
    expect(openInScope(c.task.state, c.scopeOf('u4'))).toContain('R2');
    expect(c.movedOf().map((m) => m.id)).toContain(c.R(2));
    c.task.close();
  });

  it("(b) U4's work brief shows the re-check marker and note; its review brief shows the request-confirmation note and the marker", async () => {
    const c = await stand();
    await c.settleU1();
    await c.u4Edit();
    const work = await briefText(c.task, c.run.units.u4, WORK);
    const row = work.split('\n').find((l) => l.includes(c.R(2)))!;
    expect(row).toContain(`(re-check: met by unit ${NAMES.u1}; unit ${NAMES.u4} changed`);
    expect(row).toContain('errors.ts');
    expect(work).toContain('A requirement marked «re-check» was met by another unit');
    const review = await briefText(c.task, c.run.units.u4, REVIEW);
    expect(review).toContain('Each request requirement is settled only by your confirmation');
    expect(review.split('\n').find((l) => l.includes(c.R(2)))).toContain('(re-check:');
    c.task.close();
  });

  it("(c) U4's review refutes R2 → open; confirms → covered; a later U1 confirm (foreign) does not settle a moved R2", async () => {
    const c = await stand();
    await c.settleU1();
    await c.u4Edit();
    // U1 подтверждает R2 уже после перехода: чужое подтверждение движимого требования не в счёт.
    await mustStep(
      c.task,
      c.run.units.u1,
      { confirmations: [confirmation(c.R(2), 'confirmed')] },
      { def: REVIEW, changed: U1_FILES },
    );
    await mustStep(c.task, c.run.units.u4, {}, { def: WORK, changed: [] });
    expect(c.verdictOf(2)).toBe('open');
    const refuting = await mustStep(
      c.task,
      c.run.units.u4,
      {
        confirmations: [
          confirmation(c.R(1), 'confirmed'),
          confirmation(
            c.R(2),
            'refuted',
            'errors.ts still says non-zero-balance, the request names account-not-empty',
          ),
          confirmation(c.R(3), 'confirmed'),
          confirmation(c.R(4), 'confirmed'),
        ],
      },
      { def: REVIEW, changed: [] },
    );
    expect(c.verdictOf(2)).toBe('open');
    // Вердикт не сменился (open → open): новой строки вердикта нет, причину несёт решение шага.
    const judged = (
      refuting.out.facts.requirements as { requirements: { id: string; reason: string }[] }
    ).requirements.find((r) => r.id === c.R(2));
    expect(judged?.reason).toContain('refuted by review');
    expect(c.verdictOf(1)).toBe('covered');
    await mustStep(
      c.task,
      c.run.units.u4,
      {
        // Каждая строка запроса зоны ревью отвечается заново (G2b): и подтверждённые прежде.
        confirmations: [
          confirmation(c.R(1), 'confirmed'),
          confirmation(c.R(2), 'confirmed', 'errors.ts has account-not-empty'),
          confirmation(c.R(3), 'confirmed'),
          confirmation(c.R(4), 'confirmed'),
        ],
      },
      { def: REVIEW, changed: [] },
    );
    expect(c.verdictOf(2)).toBe('covered');
    c.task.close();
  });

  it('(d) U2 changing only api files leaves R1–R4 alone; U4 changing a core-lib file U1 does not own causes no move', async () => {
    const c = await stand();
    await c.settleU1();
    await mustStep(
      c.task,
      c.run.units.u2,
      {},
      { def: WORK, changed: ['packages/api/src/store.ts'] },
    );
    for (const n of [1, 2, 3, 4]) expect(c.verdictOf(n)).toBe('covered');
    await c.u4Edit(['packages/core-lib/src/other.ts']);
    for (const n of [1, 2, 3, 4]) expect(c.verdictOf(n)).toBe('covered');
    expect(c.scopeOf('u1')?.has(c.R(2))).toBe(true);
    expect(c.movedOf()).toEqual([]);
    c.task.close();
  });

  it('(e) an integration step whose changed list is everything causes no move', async () => {
    const c = await stand();
    await c.settleU1();
    await mustStep(
      c.task,
      c.run.units.integration,
      {},
      {
        def: REVIEW,
        changed: [U1_ERRORS, U2_HANDLER, ...U4_EDIT],
      },
    );
    for (const n of [1, 2, 3, 4]) expect(c.verdictOf(n)).toBe('covered');
    expect(c.movedOf()).toEqual([]);
    c.task.close();
  });

  it('(f) a requirement waived by a human stays waived and is never moved', async () => {
    const c = await stand();
    await c.settleU1();
    c.task.append({
      kind: 'requirement.verdict',
      actor: 'human:panel',
      data: {
        requirementId: c.R(2),
        verdict: 'waived',
        evidence: [],
        reason: 'not needed',
        decisionSeq: c.task.state.seq,
      },
    });
    await c.u4Edit();
    expect(c.verdictOf(2)).toBe('waived');
    expect(c.movedOf().map((m) => m.id)).not.toContain(c.R(2));
    expect(c.movedOf().map((m) => m.id)).toContain(c.R(1));
    c.task.close();
  });

  it("(g) a parallel unit touches U2's handler → no later unit can judge it: an open line, the integration holds R5, its review is red", async () => {
    const c = await stand();
    await c.settle('u2', [5, 6, 7, 8], ['packages/api/src/store.ts', U2_HANDLER]);
    expect(c.verdictOf(5)).toBe('covered');
    await mustStep(c.task, c.run.units.u3, {}, { def: WORK, changed: [U2_HANDLER] });
    expect(c.verdictOf(5)).toBe('open');
    expect(c.lastReason(5)).toContain(NAMES.u3);
    expect(c.movedOf().find((m) => m.id === c.R(5))?.to).toBeNull();
    expect(integrationOnly(c.task.state, c.lines(), c.run.units.integration)).toContain(c.R(5));
    const { out } = await mustStep(
      c.task,
      c.run.units.integration,
      { confirmations: [5, 6, 7, 8].map((n) => confirmation(c.R(n), 'refuted', 'not re-checked')) },
      { def: REVIEW, changed: [] },
    );
    expect(out.verdict).toMatchObject({
      ok: false,
      stop: 'step',
      code: 'integration-requirements-open',
    });
    expect('reason' in out.verdict ? out.verdict.reason : '').toContain('R5');
    c.task.close();
  });

  it("(h) the mover's n/a release goes to the integration: no n/a line, the integration review is red naming R2", async () => {
    const c = await stand();
    await c.settleU1();
    await c.u4Edit();
    await mustStep(
      c.task,
      c.run.units.u4,
      {
        requirements: [naClaim(c.R(2), 'the integration gate judges it')],
        confirmations: [1, 3, 4].map((n) => confirmation(c.R(n), 'confirmed')),
      },
      { def: REVIEW, changed: [] },
    );
    expect(c.verdictOf(2)).toBe('open');
    expect(verdictLines(c.task, c.R(2)).map((l) => l.data.verdict)).not.toContain('n/a');
    expect(c.scopeOf('u1')?.has(c.R(2))).toBe(false);
    const { out } = await mustStep(
      c.task,
      c.run.units.integration,
      { confirmations: [confirmation(c.R(2), 'refuted', 'nobody confirmed it')] },
      { def: REVIEW, changed: [] },
    );
    expect(out.verdict).toMatchObject({ ok: false, code: 'integration-requirements-open' });
    expect('reason' in out.verdict ? out.verdict.reason : '').toContain('R2');
    c.task.close();
  });
});
