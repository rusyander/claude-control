import type { JournalLine } from '@agentdeck/contracts/core/journal';
import { describe, expect, it } from 'vitest';
import { tierDecisionBody } from '../records.ts';
import { ledgerPiecesOf, savingLedger, savingOf, stepSpendOf } from './ledger.ts';

/**
 * Счёт экономии делегирования (этап 18, §3.7, P204): экономия = верх − делегат − повтор − ревью,
 * со знаком; повтор и ревью до возврата — в счёт куска, офлайн-маршрут окна не тратит.
 */

const line = (kind: string, data: Record<string, unknown>, stepId?: string): JournalLine =>
  ({ kind, data, ...(stepId ? { stepId } : {}) }) as unknown as JournalLine;

const step = (stepId: string, unitId: string, stepKind = 'implement') =>
  line('step.started', { stepId, unitId, stepKind });
const tier = (stepId: string, output: Record<string, unknown>) =>
  line('decision', { class: 'tier', output }, stepId);
const session = (sessionId: string, stepId: string, route: string) =>
  line('session.started', { sessionId, stepId, route: { id: route } });
const usage = (sessionId: string, input: number) =>
  line('turn.usage', { sessionId, input, cacheRead: 999, cacheWrite: 0, output: 0 });

const DELEGATED = { delegated: true, adapter: 'claude', route: 'local:own', model: 'qwen' };

describe('stage 18: delegation saving ledger (economy/delegate)', () => {
  it('saving subtracts delegate, redo and review from the top estimate, sign kept', () => {
    const p = {
      unitId: 'u',
      route: 'r',
      topEstimate: 100,
      delegateCost: 10,
      redoCost: 120,
      reviewCost: 5,
      returned: true,
    };
    expect(savingOf(p)).toBe(-35);
    const ledger = savingLedger([
      p,
      { ...p, unitId: 'v', redoCost: 0, reviewCost: 0, returned: false },
    ]);
    expect(ledger.total).toBe(-35 + 90);
    expect(ledger.lines[0]).toBe(
      'r: top 100 − delegate 10 − redo 120 − review 5 = -35 (returned to the default provider)',
    );
    expect(ledger.lines.at(-1)).toBe('delegation saving +55 budget tokens');
  });

  it('an accepted offline delegate saves the whole top estimate', () => {
    const pieces = ledgerPiecesOf(
      [step('s1', 'u1'), tier('s1', DELEGATED), session('x1', 's1', 'local:own'), usage('x1', 40)],
      () => 300,
      (route) => route.startsWith('local:'),
    );
    expect(pieces).toEqual([
      {
        unitId: 'u1',
        route: 'claude/local:own/qwen',
        topEstimate: 300,
        delegateCost: 0,
        redoCost: 0,
        reviewCost: 0,
        returned: false,
      },
    ]);
  });

  it('a returned piece pays the redo, the review before the return and later steps', () => {
    const pieces = ledgerPiecesOf(
      [
        step('s1', 'u1'),
        tier('s1', DELEGATED),
        session('x1', 's1', 'stub:qwen'),
        usage('x1', 30),
        step('r1', 'u1', 'review'),
        tier('r1', { delegated: false }),
        session('x2', 'r1', 'claude-login'),
        usage('x2', 7),
        step('s2', 'u1'),
        tier('s2', { delegated: false, cause: { why: 'delegated-failure' } }),
        session('x3', 's2', 'claude-login'),
        usage('x3', 200),
        step('s3', 'u1', 'fix'),
        tier('s3', { delegated: false }),
        session('x4', 's3', 'claude-login'),
        usage('x4', 11),
        step('r2', 'u1', 'review'),
        tier('r2', { delegated: false }),
        session('x5', 'r2', 'claude-login'),
        usage('x5', 9),
      ],
      () => 150,
      () => false,
    );
    expect(pieces).toHaveLength(1);
    expect(pieces[0]).toMatchObject({
      delegateCost: 30,
      redoCost: 211,
      reviewCost: 7,
      returned: true,
    });
    expect(savingOf(pieces[0]!)).toBe(150 - 30 - 211 - 7);
  });

  it('F-303: a unit delegated twice is one piece, the review of an accepted piece is not charged, usage before its session is dropped', () => {
    const pieces = ledgerPiecesOf(
      [
        usage('x0', 999),
        step('s1', 'u1'),
        tier('s1', DELEGATED),
        session('x1', 's1', 'stub:qwen'),
        usage('x1', 30),
        step('s2', 'u1'),
        tier('s2', { ...DELEGATED, model: 'qwen-2' }),
        session('x2', 's2', 'stub:qwen'),
        usage('x2', 20),
        step('r1', 'u1', 'review'),
        tier('r1', { delegated: false }),
        session('x3', 'r1', 'claude-login'),
        usage('x3', 7),
      ],
      () => 100,
      () => false,
    );
    expect(pieces).toHaveLength(1);
    expect(pieces[0]).toMatchObject({
      route: 'claude/local:own/qwen-2',
      delegateCost: 50,
      reviewCost: 0,
      returned: false,
    });
  });

  it('F-304: a tier row without adapter/route/model labels the missing parts with a dash, not undefined', () => {
    const [piece] = ledgerPiecesOf(
      [step('s1', 'u1'), tier('s1', { delegated: true })],
      () => 1,
      () => false,
    );
    expect(piece!.route).toBe('-/-/-');
  });

  describe('F-39, F-76: the «no window» flag is read from the row the judge writes, per session', () => {
    const STEP_ID = '01920000-0000-7000-8000-0000000000c1';
    /** Строка `tier` ровно так, как её пишет суд: числа решения лежат в `data.numbers`, не в `output`. */
    const realTier = (offline: 0 | 1, stepId = STEP_ID): JournalLine => {
      const body = tierDecisionBody({
        ok: true,
        adapter: 'claude',
        route: { kind: 'local', id: 'x' },
        modelPattern: '*',
        model: 'qwen',
        effort: null,
        sources: { adapter: 'route', model: 'route', effort: 'cli-default' },
        asked: 'ceiling',
        applied: 'ceiling',
        warnings: [],
        learning: 'counted',
        role: null,
        roleSource: 'scenario',
        escalation: null,
        promotion: null,
        learnedKey: null,
        dropped: [],
        skipped: [],
        alternatives: [],
        started: false,
        reasons: [],
        numbers: { delegated: 1, offline },
        basis: 'modelled',
      });
      return { kind: 'decision', data: body, stepId } as unknown as JournalLine;
    };
    const onlyLocalOwn = (route: string) => route === 'local:own';

    it('F-39: a flag in data.numbers of a real row wins over the predicate (route unknown to it)', () => {
      const spent = stepSpendOf(
        [
          step(STEP_ID, 'u1'),
          realTier(1),
          session('x1', STEP_ID, 'local:user:llama'),
          usage('x1', 800),
        ],
        onlyLocalOwn,
      );
      expect([...spent]).toEqual([]);
    });

    it('F-39: a flag 0 of a real row counts the window of a route the predicate calls free', () => {
      const spent = stepSpendOf(
        [step(STEP_ID, 'u1'), realTier(0), session('x1', STEP_ID, 'local:own'), usage('x1', 800)],
        onlyLocalOwn,
      );
      expect([...spent]).toEqual([[STEP_ID, 800]]);
    });

    it('F-76: a step that changed its route inside keeps each session on its own flag, in both orders', () => {
      const cloudFirst = stepSpendOf(
        [
          step(STEP_ID, 'u1'),
          realTier(0),
          session('x1', STEP_ID, 'cli-login:claude'),
          usage('x1', 100),
          realTier(1),
          session('x2', STEP_ID, 'local:own'),
          usage('x2', 50),
        ],
        onlyLocalOwn,
      );
      expect([...cloudFirst]).toEqual([[STEP_ID, 100]]);
      const localFirst = stepSpendOf(
        [
          step(STEP_ID, 'u1'),
          realTier(1),
          session('x1', STEP_ID, 'local:own'),
          usage('x1', 50),
          realTier(0),
          session('x2', STEP_ID, 'cli-login:claude'),
          usage('x2', 100),
        ],
        onlyLocalOwn,
      );
      expect([...localFirst]).toEqual([[STEP_ID, 100]]);
    });

    it('F-76: a session opened before any judge row of its step falls back to the predicate', () => {
      const spent = stepSpendOf(
        [
          step(STEP_ID, 'u1'),
          session('x1', STEP_ID, 'local:own'),
          usage('x1', 50),
          realTier(0),
          session('x2', STEP_ID, 'cli-login:claude'),
          usage('x2', 100),
        ],
        onlyLocalOwn,
      );
      expect([...spent]).toEqual([[STEP_ID, 100]]);
    });
  });

  it('F-311, F-312: the CLI default model (null) is named «cli default», a missing part stays a dash', () => {
    const [piece] = ledgerPiecesOf(
      [
        step('s1', 'u1'),
        tier('s1', { delegated: true, adapter: 'claude', route: 'r', model: null }),
      ],
      () => 1,
      () => false,
    );
    expect(piece!.route).toBe('claude/r/cli default');
  });

  it('units never delegated are not in the ledger', () => {
    const pieces = ledgerPiecesOf(
      [
        step('s1', 'u1'),
        tier('s1', { delegated: false }),
        session('x1', 's1', 'claude-login'),
        usage('x1', 5),
      ],
      () => 10,
      () => false,
    );
    expect(pieces).toEqual([]);
  });
});
