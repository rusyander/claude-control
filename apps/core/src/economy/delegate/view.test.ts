import { afterEach, describe, expect, it } from 'vitest';
import type { JournalLine } from '@agentdeck/contracts/core/journal';
import { taskViewSchema } from '@agentdeck/contracts/core/task-view';
import {
  delegateRows,
  runDelegation,
  type DelegationRun,
} from '../../conductor/run/__fixtures__/delegation-stand.ts';
import { delegationViewOf } from './view.ts';

/**
 * Вид делегирования задачи (этап 18, §5, P204): куски с вердиктом суда `delegate` из журнала и
 * счёт экономии со знаком — отрицательная экономия показана как есть, а не спрятана в ноль.
 */

const U1 = '0193a000-0000-7000-8000-000000000001';
const S_DELEGATE = '0193a000-0000-7000-8000-0000000000a1';
const S_REDO = '0193a000-0000-7000-8000-0000000000a2';
const SES_DELEGATE = '0193a000-0000-7000-8000-0000000000b1';
const SES_REDO = '0193a000-0000-7000-8000-0000000000b2';

let seq = 0;
function line(kind: string, data: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  seq += 1;
  return {
    v: 1,
    seq,
    at: seq,
    mono: seq,
    bootId: 'b',
    taskId: 't',
    actor: 'core',
    kind,
    data,
    ...extra,
  };
}

const usage = (sessionId: string, routeId: string, input: number) =>
  line('turn.usage', {
    sessionId,
    messageId: `m${seq}`,
    input,
    cacheRead: 0,
    cacheWrite: 0,
    cacheWrite1h: 0,
    output: 0,
    routeId,
    model: 'm',
    subagent: false,
    parentSessionId: null,
    remainder: false,
  });

/** Кусок отдан платному маршруту, делегат стоил 800, красный — повтор на D 2000. */
function paidReturned(): JournalLine[] {
  seq = 0;
  return [
    line('unit.created', { unitId: U1, name: 'Rename helper', ownedPaths: ['a.ts'] }),
    line(
      'step.started',
      { stepId: S_DELEGATE, unitId: U1, stepKind: 'work' },
      { stepId: S_DELEGATE },
    ),
    line(
      'decision',
      {
        decisionId: 'd1',
        class: 'delegate',
        reasons: ['trivial piece, floor light: delegates meeting it x'],
        output: {
          verdict: 'delegate',
          difficulty: 'trivial',
          floor: 'light',
          signals: { expectedSaving: 1200 },
        },
      },
      { stepId: S_DELEGATE, unitId: U1 },
    ),
    line(
      'decision',
      {
        decisionId: 'd2',
        class: 'tier',
        output: { delegated: true, adapter: 'qwen', route: 'api-key:q', model: 'qwen3' },
      },
      { stepId: S_DELEGATE, unitId: U1 },
    ),
    line('session.started', {
      sessionId: SES_DELEGATE,
      stepId: S_DELEGATE,
      route: { id: 'api-key:q' },
    }),
    usage(SES_DELEGATE, 'api-key:q', 800),
    line('step.started', { stepId: S_REDO, unitId: U1, stepKind: 'work' }, { stepId: S_REDO }),
    line(
      'decision',
      {
        decisionId: 'd3',
        class: 'tier',
        output: {
          delegated: false,
          route: 'cli-login:claude-login',
          cause: { why: 'delegated-failure' },
        },
      },
      { stepId: S_REDO, unitId: U1 },
    ),
    line('session.started', { sessionId: SES_REDO, stepId: S_REDO, route: { id: 'claude-login' } }),
    usage(SES_REDO, 'claude-login', 2000),
  ] as unknown as JournalLine[];
}

let run: DelegationRun | null = null;
afterEach(async () => {
  await run?.stub.close();
  run = null;
});

describe('task view: delegation pieces and the saving ledger (P204)', () => {
  it('a returned piece on a paid delegate shows a NEGATIVE saving with its sign', () => {
    const view = delegationViewOf(paidReturned());
    expect(view).toBeDefined();
    expect(view!.pieces).toEqual([
      {
        unitId: U1,
        name: 'Rename helper',
        stepId: S_DELEGATE,
        verdict: 'delegate',
        difficulty: 'trivial',
        floor: 'light',
        reasons: ['trivial piece, floor light: delegates meeting it x'],
        route: 'qwen/api-key:q/qwen3',
        returned: true,
        expectedSaving: 1200,
      },
    ]);
    // top = what D spent redoing the piece (2000); actual = delegate 800 + redo 2000.
    expect(view!.saving.total).toBe(-800);
    expect(view!.saving.pieces).toEqual([
      {
        unitId: U1,
        route: 'qwen/api-key:q/qwen3',
        saving: -800,
        returned: true,
        line: expect.stringContaining('= -800'),
      },
    ]);
    expect(view!.saving.lines.at(-1)).toBe('delegation saving -800 budget tokens');
  });

  it('an accepted piece with no measured D work in the task is unpriced, not zero', () => {
    seq = 0;
    const lines = [
      line('unit.created', { unitId: U1, name: 'Rename helper', ownedPaths: ['a.ts'] }),
      line(
        'step.started',
        { stepId: S_DELEGATE, unitId: U1, stepKind: 'work' },
        { stepId: S_DELEGATE },
      ),
      line(
        'decision',
        {
          decisionId: 'd1',
          class: 'delegate',
          reasons: ['r'],
          output: { verdict: 'delegate', difficulty: 'trivial', floor: 'light', signals: {} },
        },
        { stepId: S_DELEGATE, unitId: U1 },
      ),
      line(
        'decision',
        {
          decisionId: 'd2',
          class: 'tier',
          output: { delegated: true, adapter: 'claude', route: 'local:own', model: 'q' },
        },
        { stepId: S_DELEGATE, unitId: U1 },
      ),
    ] as unknown as JournalLine[];
    const view = delegationViewOf(lines)!;
    expect(view.pieces[0]).toMatchObject({ returned: false, expectedSaving: null });
    expect(view.saving).toMatchObject({ total: 0, unpriced: 1, pieces: [] });
  });

  it('no delegate decision in the journal — no block', () => {
    expect(delegationViewOf([])).toBeUndefined();
  });

  it('keep verdicts are pieces too, with their reasons', () => {
    seq = 0;
    const lines = [
      line('unit.created', { unitId: U1, name: 'Core change', ownedPaths: ['a.ts'] }),
      line(
        'decision',
        {
          decisionId: 'd1',
          class: 'delegate',
          reasons: ['risk R2'],
          output: {
            verdict: 'keep',
            difficulty: 'hard',
            floor: 'strong',
            signals: { expectedSaving: null },
          },
        },
        { stepId: S_DELEGATE, unitId: U1 },
      ),
    ] as unknown as JournalLine[];
    const view = delegationViewOf(lines)!;
    expect(view.pieces[0]).toMatchObject({ verdict: 'keep', route: null, reasons: ['risk R2'] });
  });

  it('real loop: a returned own-model piece reaches the view and passes the strict task-view schema block', async () => {
    run = await runDelegation({ post: { 'work:0': 'red' } });
    const view = delegationViewOf(run.lines())!;
    expect(delegateRows(run).map((r) => r.verdict)).toEqual(['delegate', 'keep']);
    expect(view.pieces).toHaveLength(1);
    expect(view.pieces[0]).toMatchObject({ verdict: 'delegate', returned: true });
    expect(view.pieces[0]!.route).toMatch(/local:own/);
    // The view block is part of the strict contract: a wrong shape would fail the panel parse.
    const parsed = taskViewSchema.shape.delegation.unwrap().safeParse(view);
    expect(parsed.success).toBe(true);
  });
});
