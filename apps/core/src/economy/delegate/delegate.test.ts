import { describe, expect, it } from 'vitest';
import { decideDelegation } from './delegate.ts';
import type { DelegationInput } from './delegate.types.ts';

/**
 * Суд `delegate` (этап 18, §3.3, WP3 A1): кусок, а не задача — `trivial` (механика, полный
 * договор, риск куска ≤ R1, своя проверка его покрывает) отдаётся в задаче любого класса;
 * `routine` (реализация) — только с `delegation.implement`, в задаче S, пол `strong`. Каждая
 * причина «оставить» названа, пол — по трудности, пол роли его только поднимает.
 */

const R1 = {
  tier: 'R1' as const,
  unknown: false,
  reasons: ['code-mechanical inside its owned paths under a check: R1'],
};

const base = (more: Partial<DelegationInput> = {}): DelegationInput =>
  ({
    enabled: true,
    implement: false,
    forcedOff: null,
    role: 'mechanical',
    stepKind: 'implement',
    contractComplete: true,
    ownedPaths: ['src/a.ts'],
    taskClass: 'S',
    risk: R1,
    checkCovered: true,
    coverageWhy: 'contract check unit-tests (test-runner) reaches every owned path',
    midChecks: 'unit',
    priorFailure: null,
    delegatedBefore: false,
    humanPin: null,
    delegates: [{ label: 'claude/local:own/qwen', capability: 'standard' }],
    top: 'frontier',
    expectedSaving: null,
    ...more,
  }) as DelegationInput;

describe('stage 18: delegate judge (economy/delegate)', () => {
  it('trivial mechanical piece under a check is delegated at the light floor', () => {
    const d = decideDelegation(base());
    expect(d.verdict).toBe('delegate');
    expect(d.difficulty).toBe('trivial');
    expect(d.floor).toBe('light');
    expect(d.reasons[0]).toContain('claude/local:own/qwen');
  });

  it.each(['M', 'L', 'XL'] as const)(
    'A1: a mechanical R1 covered piece of a %s task is delegated (task class no gate)',
    (taskClass) => {
      const d = decideDelegation(base({ taskClass }));
      expect(d.reasons).toEqual([
        'trivial piece, floor light: delegates meeting it claude/local:own/qwen',
      ]);
      expect(d).toMatchObject({ verdict: 'delegate', difficulty: 'trivial', floor: 'light' });
    },
  );

  it('a piece above R1 is kept with the risk and its rule named', () => {
    const d = decideDelegation(
      base({
        taskClass: 'L',
        risk: {
          tier: 'R2',
          unknown: false,
          reasons: [
            'code-mechanical inside its owned paths under a check: R1',
            'path packages/contracts/src/x.ts is public-contract (public contract: other code and clients depend on its shape): R1 → R2',
          ],
        },
      }),
    );
    expect(d.verdict).toBe('keep');
    expect(d.difficulty).toBe('hard');
    expect(d.reasons[0]).toBe(
      'risk R2 above R1: path packages/contracts/src/x.ts is public-contract (public contract: other code and clients depend on its shape): R1 → R2',
    );
  });

  it('unknown risk is R2 and keeps the piece, named unknown', () => {
    const d = decideDelegation(
      base({
        risk: {
          tier: 'R2',
          unknown: true,
          reasons: ['unknown: the unit names no owned paths — R2 (ceiling)'],
        },
      }),
    );
    expect(d.verdict).toBe('keep');
    expect(d.reasons).toContain(
      'risk R2 above R1: unknown: the unit names no owned paths — R2 (ceiling)',
    );
  });

  it('R0 text piece under its check is trivial too', () => {
    const d = decideDelegation(
      base({ risk: { tier: 'R0', unknown: false, reasons: ['text only (docs): R0'] } }),
    );
    expect(d.verdict).toBe('delegate');
  });

  it('a piece its own check does not reach is kept even when the task is covered', () => {
    const d = decideDelegation(
      base({
        checkCovered: false,
        coverageWhy: 'contract check unit-tests does not reach tools/x.ts',
      }),
    );
    expect(d.verdict).toBe('keep');
    expect(d.reasons[0]).toBe(
      'piece is not covered by its contract check: contract check unit-tests does not reach tools/x.ts',
    );
  });

  it('unknown coverage keeps the piece with the cause', () => {
    const d = decideDelegation(
      base({ checkCovered: null, coverageWhy: 'check registry of r1 unread: not read yet' }),
    );
    expect(d.reasons[0]).toBe(
      'check coverage of the piece is unknown: check registry of r1 unread: not read yet',
    );
    // Неизвестное покрытие — не «покрыто»: иначе кусок стал бы trivial (чистая механика R1).
    expect(d.difficulty).toBe('hard');
    expect(d.verdict).toBe('keep');
  });

  it('every keep reason is named, not only the first', () => {
    const d = decideDelegation(
      base({
        enabled: false,
        contractComplete: false,
        ownedPaths: ['**'],
        taskClass: 'L',
        risk: { tier: 'R3', unknown: false, reasons: ['path db/x.sql is migration (m): R1 → R3'] },
        checkCovered: null,
        coverageWhy: 'the piece names no contract check (no plan piece found)',
        midChecks: 'none',
        humanPin: 'model on the step',
        delegates: [],
      }),
    );
    expect(d.verdict).toBe('keep');
    expect(d.reasons).toEqual([
      'delegation is off (lead.delegation.enabled)',
      'plan contract incomplete: files, interface or check missing',
      'piece declares no paths of its own: the scope rung (L2) has nothing to check',
      'risk R3 above R1: path db/x.sql is migration (m): R1 → R3',
      'check coverage of the piece is unknown: the piece names no contract check (no plan piece found)',
      'no mid checks verify a delegated step (L1)',
      'human pin: model on the step',
      'single-provider: no allowlisted delegate grants this role',
    ]);
    expect(d.difficulty).toBe('hard');
  });

  it('max quality names its own reason for the switch being off', () => {
    const d = decideDelegation(base({ enabled: false, forcedOff: 'profile max-quality' }));
    expect(d.reasons).toEqual(['profile max-quality']);
  });

  it('implement with the flag on, class S, R1, covered ⇒ routine, delegated at the strong floor', () => {
    const d = decideDelegation(
      base({
        role: 'implement',
        implement: true,
        delegates: [{ label: 'claude/login/sonnet', capability: 'strong' }],
      }),
    );
    expect(d).toMatchObject({ verdict: 'delegate', difficulty: 'routine', floor: 'strong' });
    expect(d.reasons).toEqual([
      'routine piece, floor strong: delegates meeting it claude/login/sonnet',
    ]);
  });

  it('implement with the flag off is kept: «flag off» named', () => {
    const d = decideDelegation(
      base({ role: 'implement', delegates: [{ label: 's', capability: 'strong' }] }),
    );
    expect(d.verdict).toBe('keep');
    expect(d.reasons).toEqual(['implement pieces are not delegated: delegation.implement is off']);
  });

  it('implement outside class S is kept with the class named', () => {
    const d = decideDelegation(
      base({
        role: 'implement',
        implement: true,
        taskClass: 'M',
        delegates: [{ label: 's', capability: 'strong' }],
      }),
    );
    expect(d.reasons).toEqual([
      'implement pieces are delegated only in class S tasks: task class M',
      'no allowlisted delegate meets the floor frontier: s=strong',
    ]);
    expect(d.difficulty).toBe('hard');
  });

  it('a routine piece keeps the strong floor even when the role floor is lower', () => {
    const d = decideDelegation(
      base({
        role: 'implement',
        implement: true,
        floors: { implement: 'light' },
        delegates: [{ label: 'q', capability: 'standard' }],
      }),
    );
    expect(d.floor).toBe('strong');
    expect(d.reasons).toEqual(['no allowlisted delegate meets the floor strong: q=standard']);
  });

  it('a routine implement piece below the floor names it', () => {
    const d = decideDelegation(base({ role: 'implement', implement: true }));
    expect(d.reasons).toEqual([
      'no allowlisted delegate meets the floor strong: claude/local:own/qwen=standard',
    ]);
  });

  it('lead roles are never delegated', () => {
    const d = decideDelegation(base({ role: 'review' }));
    expect(d.reasons).toContain(
      'role review is never delegated: lead roles stay on the default provider',
    );
  });

  it('a delegate below the floor keeps the piece and names both', () => {
    const d = decideDelegation(
      base({ floors: { mechanical: 'strong' }, delegates: [{ label: 'x', capability: 'light' }] }),
    );
    expect(d.floor).toBe('strong');
    expect(d.reasons).toEqual(['no allowlisted delegate meets the floor strong: x=light']);
  });

  it('an unknown-class delegate meets no floor', () => {
    const d = decideDelegation(base({ delegates: [{ label: 'u', capability: 'unknown' }] }));
    expect(d.verdict).toBe('keep');
  });

  it('the role floor is capped at the default provider class', () => {
    const d = decideDelegation(base({ floors: { mechanical: 'frontier' }, top: 'standard' }));
    expect(d.floor).toBe('standard');
    expect(d.verdict).toBe('delegate');
  });

  it('a prior failure or an earlier delegation keeps the unit on D', () => {
    expect(decideDelegation(base({ priorFailure: 'delegated-failure' })).reasons).toEqual([
      'unit already had a delegated-failure: it stays on the default provider',
    ]);
    expect(decideDelegation(base({ delegatedBefore: true })).reasons).toEqual([
      'unit was delegated once: its fix and redo steps stay on the default provider',
    ]);
  });

  it('expected saving: null is not judged (prior + pilot flag), ≤ 0 keeps, > 0 passes', () => {
    expect(decideDelegation(base({ expectedSaving: null })).verdict).toBe('delegate');
    expect(decideDelegation(base({ expectedSaving: 0 })).reasons).toEqual([
      'expected saving 0 ≤ 0',
    ]);
    expect(decideDelegation(base({ expectedSaving: 10 })).verdict).toBe('delegate');
  });

  it('an unknown class of D never shrinks the implement floor: a light delegate does not take the piece (F-104)', () => {
    const d = decideDelegation(
      base({
        role: 'implement',
        implement: true,
        delegates: [{ label: 'light-del', capability: 'light' }],
        top: 'unknown',
      }),
    );
    expect(d.verdict).toBe('keep');
    expect(d.floor).toBe('strong');
  });

  it.each(['standard', 'light'] as const)(
    'F-32: the implement floor strong is absolute: D of class %s does not lower it, a delegate of that class keeps the piece',
    (cls) => {
      const d = decideDelegation(
        base({
          role: 'implement',
          implement: true,
          delegates: [{ label: 'weak-del', capability: cls }],
          top: cls,
        }),
      );
      expect(d.verdict).toBe('keep');
      expect(d.floor).toBe('strong');
      expect(d.reasons).toEqual([
        `no allowlisted delegate meets the floor strong: weak-del=${cls}`,
      ]);
    },
  );

  it('F-32: a strong delegate still takes the implement piece when D is weaker than strong', () => {
    const d = decideDelegation(
      base({
        role: 'implement',
        implement: true,
        delegates: [{ label: 'strong-del', capability: 'strong' }],
        top: 'standard',
      }),
    );
    expect(d).toMatchObject({ verdict: 'delegate', floor: 'strong', difficulty: 'routine' });
  });

  it('F-302: an unknown role and empty owned paths are named and keep the piece', () => {
    const noRole = decideDelegation(base({ role: null }));
    expect(noRole.verdict).toBe('keep');
    expect(noRole.reasons.join('\n')).toContain('role none is never delegated');
    const noPaths = decideDelegation(base({ ownedPaths: [] }));
    expect(noPaths.verdict).toBe('keep');
  });

  it('F-302: the risk reason is cut at 600 characters; a prior failure outranks the earlier delegation', () => {
    const long = 'x'.repeat(900);
    const risky = decideDelegation(
      base({ risk: { tier: 'R2', unknown: false, reasons: ['first', long] } }),
    );
    expect(risky.reasons.find((r) => r.startsWith('risk R2'))!.length).toBe(600);
    const both = decideDelegation(
      base({ priorFailure: 'delegated-failure', delegatedBefore: true }),
    );
    expect(both.reasons).toEqual([
      'unit already had a delegated-failure: it stays on the default provider',
    ]);
  });

  it('F-310: the cut never splits a surrogate pair of the risk reason', () => {
    // «risk R2 above R1: » = 18 знаков, затем 581 знак — пара начинается ровно на границе 600.
    const reason = `${'x'.repeat(581)}😀tail`;
    const got = decideDelegation(
      base({ risk: { tier: 'R2', unknown: false, reasons: ['first', reason] } }),
    );
    const text = got.reasons.find((r) => r.startsWith('risk R2'))!;
    expect(text.length).toBe(599);
    expect(text.endsWith('x')).toBe(true);
  });

  it('signals carry every input the verdict read', () => {
    const d = decideDelegation(base({ taskClass: 'L' }));
    expect(d.signals).toMatchObject({
      role: 'mechanical',
      paths: 1,
      delegates: 1,
      top: 'frontier',
      taskClass: 'L',
      risk: 'R1',
      riskUnknown: false,
      checkCovered: true,
      coverage: 'contract check unit-tests (test-runner) reaches every owned path',
      expectedSaving: null,
    });
  });
});
