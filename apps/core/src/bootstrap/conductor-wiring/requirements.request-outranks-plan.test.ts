import type { JournalLine } from '@agentdeck/contracts/core/journal';
import { describe, expect, it } from 'vitest';
import { seedTsL03Split } from '../../conductor/gates/__fixtures__/ts-l-03-split.ts';
import { seedTsL04Run, STATEMENT } from '../../conductor/gates/__fixtures__/ts-l-04-2511.ts';
import { R1, R2, seedRequirements } from '../../conductor/model-tools/__fixtures__/seed.ts';
import { openInScope, unitRequirementScope } from '../../conductor/requirements/index.ts';
import { openFresh } from '../../journal/__fixtures__/journal-harness.ts';
import { newId } from '../../lib/ids/uuidv7.ts';
import {
  confirmation,
  coveredClaim,
  linesOf,
  mustStep,
  REVIEW,
  runStep,
  WORK,
} from './__fixtures__/settled-harness.ts';

/**
 * Настоящий прогон этапа 13 ts-l-04 от 25.11: куски core/api/cli ничего не судили (кусок `gate`
 * роли `integrate` забрал общие строки), `gate` пошёл за договором плана против R1/R13 и сдал
 * «покрыто» одной записью проверки без слова о литерале. Запрос главнее плана: исполнитель держит
 * строки запроса, которые исполняет, а единица деления закрывает строку запроса только
 * подтверждением ревью с причиной.
 *
 * @covers bootstrap/conductor-wiring/requirements.ts
 */

const ALL = Array.from({ length: 15 }, (_, i) => i + 1);
const CORE_ROWS = [...Array.from({ length: 9 }, (_, i) => i + 1), 15];

async function stand() {
  const { task } = await openFresh();
  const run = seedTsL04Run(task);
  const R = (n: number): string => run.req[n]!;
  const lines = (): JournalLine[] => linesOf(task);
  const verdictOf = (n: number) => task.state.requirements[R(n)]!.verdict;
  const scopeOf = (unit: keyof typeof run.units) =>
    unitRequirementScope(task.state, lines(), run.units[unit]);
  const confirmAll = (ns: number[], verdict: 'confirmed' | 'refuted' = 'confirmed') =>
    ns.map((n) => confirmation(R(n), verdict));
  /** Работа core «покрыла» свои строки записью; ревью подтвердило каждую. */
  const settleCore = async () => {
    await mustStep(
      task,
      run.units.core,
      { requirements: CORE_ROWS.map((n) => coveredClaim(R(n))) },
      {
        def: WORK,
        changed: [STATEMENT],
      },
    );
    await mustStep(
      task,
      run.units.core,
      { confirmations: confirmAll(CORE_ROWS) },
      {
        def: REVIEW,
        changed: [STATEMENT],
      },
    );
  };
  return { task, run, R, lines, verdictOf, scopeOf, confirmAll, settleCore };
}

const refusedText = (reply: unknown): string => JSON.stringify(reply);

describe('G2a: a review/integrate-role piece never strips a shared row from the implementer', () => {
  it('(a) R1 is in scope(core) AND scope(gate); core keeps all ten of its rows, gate all fifteen', async () => {
    const c = await stand();
    expect(c.scopeOf('core')?.has(c.R(1))).toBe(true);
    expect(c.scopeOf('gate')?.has(c.R(1))).toBe(true);
    expect([...(c.scopeOf('core') ?? [])].sort()).toEqual(CORE_ROWS.map(c.R).sort());
    expect(c.scopeOf('gate')?.size).toBe(15);
    expect(c.scopeOf('api')?.has(c.R(10))).toBe(true);
    expect(c.scopeOf('cli')?.has(c.R(13))).toBe(true);
    c.task.close();
  });

  it('(e) the real integration piece sharing R12 still takes it from cli (P216)', async () => {
    const { task } = await openFresh();
    const split = seedTsL03Split(task, { integrationPiece: [12] });
    const lines = linesOf(task);
    expect(unitRequirementScope(task.state, lines, split.units.cli)?.has(split.req[12]!)).toBe(
      false,
    );
    expect(
      unitRequirementScope(task.state, lines, split.units.integration)?.has(split.req[12]!),
    ).toBe(true);
    task.close();
  });
});

describe('G2b: a split unit settles a request row only through a review confirmation with a reason', () => {
  it('(b) core claims R1 covered by a record; its review without confirmations is refused naming R1; with them R1 is covered', async () => {
    const c = await stand();
    await mustStep(
      c.task,
      c.run.units.core,
      { requirements: CORE_ROWS.map((n) => coveredClaim(c.R(n))) },
      {
        def: WORK,
        changed: [STATEMENT],
      },
    );
    const refused = await runStep(
      c.task,
      c.run.units.core,
      {},
      { def: REVIEW, changed: [STATEMENT] },
    );
    expect(refused.reply).toMatchObject({ ok: false, code: 'invalid' });
    expect(refusedText(refused.reply)).toContain('confirmations');
    expect(refusedText(refused.reply)).toContain(`R1 ${c.R(1)}`);
    await mustStep(
      c.task,
      c.run.units.core,
      { confirmations: c.confirmAll(CORE_ROWS) },
      {
        def: REVIEW,
        changed: [STATEMENT],
      },
    );
    expect(c.verdictOf(1)).toBe('covered');
    c.task.close();
  });

  it("a review's own refuting confirmation of a row its work claimed covered by a record leaves it open", async () => {
    const c = await stand();
    await mustStep(
      c.task,
      c.run.units.core,
      { requirements: CORE_ROWS.map((n) => coveredClaim(c.R(n))) },
      {
        def: WORK,
        changed: [STATEMENT],
      },
    );
    await mustStep(
      c.task,
      c.run.units.core,
      {
        confirmations: [
          confirmation(c.R(1), 'refuted', 'returns extra keys'),
          ...c.confirmAll(CORE_ROWS.filter((n) => n !== 1)),
        ],
      },
      { def: REVIEW, changed: [STATEMENT] },
    );
    expect(c.verdictOf(1)).toBe('open');
    expect(c.verdictOf(2)).toBe('covered');
    c.task.close();
  });
});

describe("G1 + G2 on the ts-l-04 chain: gate's edits move the rows it touched, and its review answers for them", () => {
  it('(c) gate changes core-lib statement.ts after core was confirmed → R1 moves to gate and is open', async () => {
    const c = await stand();
    await c.settleCore();
    expect(c.verdictOf(1)).toBe('covered');
    await mustStep(c.task, c.run.units.gate, {}, { def: WORK, changed: [STATEMENT] });
    expect(c.verdictOf(1)).toBe('open');
    expect(openInScope(c.task.state, c.scopeOf('gate'))).toContain('R1');
    c.task.close();
  });

  it('(d) gate review with records-only covered for R1/R10/R13 is refused listing all three; a refuting confirmation of R1 leaves R1 open in scope(gate)', async () => {
    const c = await stand();
    const rest = ALL.filter((n) => ![1, 10, 13].includes(n));
    const refused = await runStep(
      c.task,
      c.run.units.gate,
      {
        requirements: [1, 10, 13].map((n) => coveredClaim(c.R(n))),
        confirmations: c.confirmAll(rest),
      },
      { def: REVIEW, changed: [STATEMENT] },
    );
    expect(refused.reply).toMatchObject({ ok: false, code: 'invalid' });
    for (const n of [1, 10, 13]) expect(refusedText(refused.reply)).toContain(`R${n} ${c.R(n)}`);
    for (const n of rest) expect(refusedText(refused.reply)).not.toContain(`R${n} ${c.R(n)}`);
    const refuting = await mustStep(
      c.task,
      c.run.units.gate,
      {
        requirements: [10, 13].map((n) => coveredClaim(c.R(n))),
        confirmations: [
          confirmation(
            c.R(1),
            'refuted',
            'returns { accountId, from, to, ... }, the request names { accountId, opening, lines, closing }',
          ),
          ...c.confirmAll(ALL.filter((n) => n !== 1)),
        ],
      },
      { def: REVIEW, changed: [STATEMENT] },
    );
    expect(refuting.reply).toMatchObject({ ok: true });
    expect(c.verdictOf(1)).toBe('open');
    expect(openInScope(c.task.state, c.scopeOf('gate'))).toContain('R1');
    expect(c.verdictOf(13)).toBe('covered');
    c.task.close();
  });

  it('(e) negatives: a non-split review with records only is not refused and covers', async () => {
    const { task } = await openFresh();
    seedRequirements(task, [R1, R2]);
    const unit = newId();
    await mustStep(task, unit, { requirements: [coveredClaim(R1)] }, { def: WORK });
    await mustStep(task, unit, { requirements: [coveredClaim(R1)] }, { def: REVIEW });
    expect(task.state.requirements[R1]?.verdict).toBe('covered');
    task.close();
  });

  it('(e) negatives: a cross review of a split unit is not refused for missing confirmations', async () => {
    const c = await stand();
    const run = await runStep(
      c.task,
      c.run.units.core,
      { requirements: [coveredClaim(c.R(1))] },
      { def: REVIEW, changed: [STATEMENT], cross: true },
    );
    expect(run.reply).toMatchObject({ ok: true });
    c.task.close();
  });
});
