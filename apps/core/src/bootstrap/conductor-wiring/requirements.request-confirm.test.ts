import { describe, expect, it } from 'vitest';
import { seedTsL03Run } from '../../conductor/gates/__fixtures__/ts-l-03-2511.ts';
import { seedTsL04Run, STATEMENT } from '../../conductor/gates/__fixtures__/ts-l-04-2511.ts';
import { openFresh } from '../../journal/__fixtures__/journal-harness.ts';
import {
  confirmation,
  coveredClaim,
  naClaim,
  REVIEW,
  runStep,
  WORK,
} from './__fixtures__/settled-harness.ts';

/**
 * Отказ `step_done` ревью единицы деления без подтверждения строки запроса (G2b, ts-l-04 этапа 13
 * от 25.11): `gate` сдала R1/R13 «покрыто» одной записью проверки. Отказ называет пропущенные строки
 * (не больше восьми, остальное числом) и касается только ревью, не второго ревью, не рабочего шага;
 * закрытое n/a, снятое человеком и строки не из запроса ответа не требуют.
 *
 * @covers conductor/model-tools/step-done.ts
 */

const CORE_ROWS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 15];

async function stand() {
  const { task } = await openFresh();
  const run = seedTsL04Run(task);
  const R = (n: number): string => run.req[n]!;
  const verdict = (n: number, v: 'n/a' | 'waived') =>
    task.append({
      kind: 'requirement.verdict',
      actor: v === 'waived' ? 'human:panel' : 'core',
      data: { requirementId: R(n), verdict: v, evidence: [], reason: 'seeded', decisionSeq: 1 },
    });
  const review = (fields: Record<string, unknown>, cross = false) =>
    runStep(task, run.units.core, fields, { def: REVIEW, changed: [STATEMENT], cross });
  const confirmed = (ns: number[]) => ns.map((n) => confirmation(R(n), 'confirmed'));
  return { task, run, R, verdict, review, confirmed };
}

describe('step_done of a review in a split unit answers for every request row of its scope', () => {
  it('the refusal names the missing rows, at most eight, the rest by number', async () => {
    const c = await stand();
    const refused = await c.review({});
    expect(refused.reply).toMatchObject({ ok: false, code: 'invalid' });
    const text = JSON.stringify(refused.reply);
    for (const n of CORE_ROWS.slice(0, 8)) expect(text).toContain(`R${n} ${c.R(n)}`);
    for (const n of CORE_ROWS.slice(8)) expect(text).not.toContain(`R${n} ${c.R(n)}`);
    expect(text).toContain('(+2 more)');
    c.task.close();
  });

  it('a confirmation of every row, or an own n/a claim for it, answers; both accepted', async () => {
    const c = await stand();
    const run = await c.review({
      requirements: [naClaim(c.R(15), 'integration judges it')],
      confirmations: c.confirmed(CORE_ROWS.filter((n) => n !== 15)),
    });
    expect(run.reply).toMatchObject({ ok: true });
    c.task.close();
  });

  it('a row already n/a or waived needs no answer', async () => {
    const c = await stand();
    c.verdict(1, 'n/a');
    c.verdict(2, 'waived');
    const run = await c.review({ confirmations: c.confirmed(CORE_ROWS.filter((n) => n > 2)) });
    expect(run.reply).toMatchObject({ ok: true });
    c.task.close();
  });

  it('a work step and a cross review are not asked for confirmations', async () => {
    const c = await stand();
    const work = await runStep(c.task, c.run.units.core, {}, { def: WORK, changed: [STATEMENT] });
    expect(work.reply).toMatchObject({ ok: true });
    expect((await c.review({}, true)).reply).toMatchObject({ ok: true });
    c.task.close();
  });

  it('a requirement of the review source (added by the plan check) needs no confirmation', async () => {
    const { task } = await openFresh();
    const run = seedTsL03Run(task);
    // R12 — `added:0`, источник `review`; единица U1 держит его, но отвечать за него не должна.
    const answered = await runStep(
      task,
      run.units.u1,
      { confirmations: [1, 2, 3, 4].map((n) => confirmation(run.req[n]!, 'confirmed')) },
      { def: REVIEW, changed: [] },
    );
    expect(answered.reply).toMatchObject({ ok: true });
    task.close();
  });

  it('a covered claim by records in the same review does not replace the confirmation', async () => {
    const c = await stand();
    const refused = await c.review({
      requirements: [coveredClaim(c.R(1))],
      confirmations: c.confirmed(CORE_ROWS.filter((n) => n !== 1)),
    });
    expect(refused.reply).toMatchObject({ ok: false, code: 'invalid' });
    expect(JSON.stringify(refused.reply)).toContain(`R1 ${c.R(1)}`);
    c.task.close();
  });
});
