import type { JournalLine } from '@agentdeck/contracts/core/journal';
import { afterEach, describe, expect, it } from 'vitest';
import {
  delegateRows,
  runDelegation,
  tierRows,
  type DelegationRun,
} from './__fixtures__/delegation-stand.ts';

/**
 * P200 (этап 18, §3.4): решение о делегировании записано РАНЬШЕ сеанса — строка `delegate`, затем
 * строка `tier`, которая её применила, затем `session.started`. Порядок читается из журнала
 * настоящего цикла дирижёра (суды `delegate` + `tier`, заглушка модели): сеанс, начатый до
 * решения, остался бы без записанной причины, а `tier` без `delegate` выбрал бы делегата по
 * вердикту, которого журнал не видел.
 */

let run: DelegationRun | null = null;
afterEach(async () => {
  await run?.stub.close();
  run = null;
});

type Mark = 'delegate' | 'tier' | 'session';

/** Нужные строки журнала по порядку записи. */
function marks(r: DelegationRun): Mark[] {
  return r.lines().flatMap((l): Mark[] => {
    if (l.kind === 'session.started') return ['session'];
    if (l.kind !== 'decision') return [];
    const cls = (l as JournalLine<'decision'>).data.class;
    return cls === 'delegate' ? ['delegate'] : cls === 'tier' ? ['tier'] : [];
  });
}

/** Каждый сеанс предварён своей строкой `tier`, а каждая строка `delegate` — следом своя `tier`. */
function assertOrder(seq: readonly Mark[]): void {
  seq.forEach((m, i) => {
    if (m === 'session') expect(seq[i - 1], `session at ${i} in ${seq.join(',')}`).toBe('tier');
    if (m === 'delegate') {
      expect(seq[i + 1], `delegate at ${i} in ${seq.join(',')}`).toBe('tier');
      expect(seq[i + 2], `delegate at ${i} in ${seq.join(',')}`).toBe('session');
    }
  });
}

describe('stage 18 P200: the delegation decision is written before the session starts', () => {
  it('first pass: delegate, tier, session — and the tier row carries the verdict of the row before it', async () => {
    run = await runDelegation();
    expect(run.stand.task.state.task).toBe('done');
    const seq = marks(run);
    expect(seq.filter((m) => m === 'delegate').length).toBeGreaterThanOrEqual(1);
    assertOrder(seq);
    const verdicts = delegateRows(run).map((d) => d.verdict === 'delegate');
    const applied = tierRows(run)
      .filter((t) => t.stepDefId === 'work')
      .map((t) => t.out.delegated === true);
    expect(applied.slice(0, verdicts.length)).toEqual(verdicts);
  });

  it('the redo round after a red check: its own delegate row comes before its own tier row and session', async () => {
    run = await runDelegation({ post: { 'work:0': 'red' } });
    expect(run.stand.task.state.task).toBe('done');
    const seq = marks(run);
    assertOrder(seq);
    // Две работы (круг 0 и повтор) — две строки `delegate`, каждая раньше своего сеанса.
    expect(seq.filter((m) => m === 'delegate')).toHaveLength(
      tierRows(run).filter((t) => t.stepDefId === 'work').length,
    );
  });
});
