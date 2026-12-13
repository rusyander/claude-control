import type { JournalLine } from '@agentdeck/contracts/core/journal';
import { describe, expect, it } from 'vitest';
import { ledgerPiecesOf } from './ledger.ts';
import { delegationPiecesOf, delegationViewOf } from './view.ts';

/**
 * Ревью этапа 18 (F-23, F-54, F-55, F-56, F-306, F-307): вид делегирования и счёт экономии на журналах,
 * где ошибка прежних версий давала другое число.
 */

const U1 = '0193a000-0000-7000-8000-000000000001';
const U2 = '0193a000-0000-7000-8000-000000000002';
const U3 = '0193a000-0000-7000-8000-000000000003';
const U4 = '0193a000-0000-7000-8000-000000000004';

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
const J = (rows: unknown[]): JournalLine[] => rows as unknown as JournalLine[];

const unit = (unitId: string) =>
  line('unit.created', { unitId, name: `unit ${unitId.slice(-1)}`, ownedPaths: [] });
const step = (stepId: string, unitId: string, stepKind = 'work') =>
  line('step.started', { stepId, unitId, stepKind }, { stepId });
const verdict = (unitId: string, stepId: string) =>
  line(
    'decision',
    {
      decisionId: `d-${stepId}`,
      class: 'delegate',
      reasons: ['r'],
      output: { verdict: 'delegate', difficulty: 'trivial', floor: 'light', signals: {} },
    },
    { stepId, unitId },
  );
/** `numbers` — на строке решения рядом с `output`, как их пишет `tierDecisionBody`. */
const tier = (
  stepId: string,
  unitId: string,
  output: Record<string, unknown>,
  numbers: Record<string, number> = {},
) =>
  line(
    'decision',
    { decisionId: `t-${stepId}`, class: 'tier', numbers, output },
    { stepId, unitId },
  );
const session = (sessionId: string, stepId: string, route: string) =>
  line('session.started', { sessionId, stepId, route: { id: route } });
const usage = (sessionId: string, messageId: string, input: number, output = 0) =>
  line('turn.usage', {
    sessionId,
    messageId,
    input,
    cacheRead: 0,
    cacheWrite: 0,
    cacheWrite1h: 0,
    output,
    routeId: 'x',
    model: 'm',
    subagent: false,
    parentSessionId: null,
    remainder: false,
  });
const DELEGATED = (route: string, extra: Record<string, unknown> = {}) => ({
  delegated: true,
  adapter: 'claude',
  route,
  model: 'q',
  ...extra,
});

describe('F-54: a repeated messageId replaces the earlier usage row', () => {
  it('the delegate cost is the last row of the message, not the sum of its growing rows', () => {
    seq = 0;
    const lines = J([
      step('s1', 'u1'),
      tier('s1', 'u1', DELEGATED('api-key:q')),
      session('x1', 's1', 'api-key:q'),
      usage('x1', 'm1', 100, 10),
      usage('x1', 'm1', 100, 500),
      step('s2', 'u1'),
      tier('s2', 'u1', { delegated: false, cause: { why: 'delegated-failure' } }),
      session('x2', 's2', 'cli-login:c'),
      usage('x2', 'm2', 2000),
    ]);
    const [piece] = ledgerPiecesOf(
      lines,
      () => 2000,
      () => false,
    );
    expect(piece).toMatchObject({ delegateCost: 600, redoCost: 2000 });
  });

  it('the view average of D own steps takes the last row of a message too', () => {
    seq = 0;
    const view = delegationViewOf(
      J([
        unit(U1),
        unit(U2),
        step('s1', U1),
        verdict(U1, 's1'),
        tier('s1', U1, DELEGATED('local:own')),
        step('d1', U2),
        tier('d1', U2, { delegated: false }),
        session('xd', 'd1', 'cli-login:c'),
        usage('xd', 'm1', 100, 10),
        usage('xd', 'm1', 100, 500),
      ]),
    )!;
    expect(view.saving.pieces[0]!.line).toContain('top 600 ');
  });
});

describe('F-55: the price of an accepted piece is the mean of D own work steps', () => {
  it('averages the own steps of other units, leaving out delegated steps and the piece itself', () => {
    seq = 0;
    const view = delegationViewOf(
      J([
        unit(U1),
        unit(U2),
        unit(U3),
        unit(U4),
        // Принятый кусок U1 и его собственный шаг (в среднее не входит).
        step('s1', U1),
        verdict(U1, 's1'),
        tier('s1', U1, DELEGATED('local:own')),
        step('s1b', U1),
        tier('s1b', U1, { delegated: false }),
        session('xb', 's1b', 'cli-login:c'),
        usage('xb', 'mb', 9000),
        // Шаги D других единиц: 1000 и 3000 — среднее 2000.
        step('a', U2),
        tier('a', U2, { delegated: false }),
        session('xa', 'a', 'cli-login:c'),
        usage('xa', 'ma', 1000),
        step('c', U3),
        tier('c', U3, { delegated: false }),
        session('xc', 'c', 'cli-login:c'),
        usage('xc', 'mc', 3000),
        // Делегированный шаг другой единицы в среднее не входит.
        step('e', U4),
        tier('e', U4, { delegated: true, adapter: 'claude', route: 'api-key:q', model: 'q' }),
        session('xe', 'e', 'api-key:q'),
        usage('xe', 'me', 7000),
      ]),
    )!;
    const piece = view.saving.pieces.find((p) => p.unitId === U1)!;
    expect(piece.line).toContain('top 2000 − delegate 0');
  });
});

describe('F-56: a step the journal marks offline spends no window', () => {
  const journal = (route: string, withFlag: boolean): JournalLine[] => {
    seq = 0;
    return J([
      unit(U1),
      step('s1', U1),
      verdict(U1, 's1'),
      tier('s1', U1, DELEGATED(route), withFlag ? { offline: 1 } : {}),
      session('x1', 's1', route),
      usage('x1', 'm1', 800),
      step('s2', U1),
      tier('s2', U1, { delegated: false, cause: { why: 'delegated-failure' } }),
      session('x2', 's2', 'cli-login:c'),
      usage('x2', 'm2', 2000),
    ]);
  };

  it('a loopback user route flagged offline by the decision costs the window nothing', () => {
    const view = delegationViewOf(journal('local:user:llama', true))!;
    expect(view.saving.pieces[0]!.line).toContain('delegate 0 ');
  });

  it('a route with no flag in the row falls back to the predicate (own model stays free)', () => {
    expect(delegationViewOf(journal('local:own', false))!.saving.pieces[0]!.line).toContain(
      'delegate 0 ',
    );
    expect(delegationViewOf(journal('local:user:llama', false))!.saving.pieces[0]!.line).toContain(
      'delegate 800 ',
    );
  });
});

describe('F-306: own steps on an offline route do not distort the D average', () => {
  it('a D step flagged offline is left out of the mean', () => {
    seq = 0;
    const view = delegationViewOf(
      J([
        unit(U1),
        unit(U2),
        unit(U3),
        step('s1', U1),
        verdict(U1, 's1'),
        tier('s1', U1, DELEGATED('local:own')),
        step('a', U2),
        tier('a', U2, { delegated: false }),
        session('xa', 'a', 'cli-login:c'),
        usage('xa', 'ma', 1000),
        step('c', U3),
        tier('c', U3, { delegated: false }, { offline: 1 }),
        session('xc', 'c', 'local:user:llama'),
        usage('xc', 'mc', 50000),
      ]),
    )!;
    expect(view.saving.pieces[0]!.line).toContain('top 1000 ');
  });
});

describe('F-307: a returned piece with no measured redo is unpriced', () => {
  it('redo cost 0 yields no top estimate instead of a made-up zero', () => {
    seq = 0;
    const view = delegationViewOf(
      J([
        unit(U1),
        step('s1', U1),
        verdict(U1, 's1'),
        tier('s1', U1, DELEGATED('api-key:q')),
        session('x1', 's1', 'api-key:q'),
        usage('x1', 'm1', 800),
        step('s2', U1),
        tier('s2', U1, { delegated: false, cause: { why: 'delegated-failure' } }),
      ]),
    )!;
    expect(view.saving).toMatchObject({ unpriced: 1, pieces: [] });
  });
});

describe('F-23: the pieces of the estimate reply carry the route and the return', () => {
  it('delegationPiecesOf merges the route of the ledger into a delegated piece', () => {
    seq = 0;
    const pieces = delegationPiecesOf(
      J([unit(U1), step('s1', U1), verdict(U1, 's1'), tier('s1', U1, DELEGATED('local:own'))]),
    );
    expect(pieces[0]).toMatchObject({
      verdict: 'delegate',
      route: 'claude/local:own/q',
      returned: false,
    });
  });
});
