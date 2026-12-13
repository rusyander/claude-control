import { describe, expect, it } from 'vitest';
import { exhaustedRefusal } from './final-gate.ts';

describe('finalGate: rounds exhausted while compose still asks for a run (s13 1c)', () => {
  const units = [{ checkId: 'pkg:typecheck', unit: 'core-lib', grade: 'unit' as const }];
  const held = {
    code: 'red-unchanged' as const,
    subject: 'js:typecheck:. (defect: x); part gate: twin pkg:typecheck:core-lib not run yet',
    next: 'шаг исправления',
  };

  it('the refusal names the held whole-repo red beside the missing record (P03)', () => {
    expect(exhaustedRefusal({ kind: 'run', units, held: [held] }, 3)).toEqual({
      kind: 'refuse',
      unmet: [
        held,
        {
          code: 'record-missing',
          subject: 'pkg:typecheck:core-lib (unit)',
          next: 'the run gave no composable record',
        },
      ],
      next: 'still missing records after 3 rounds: see the runs of this gate; шаг исправления',
    });
  });

  it('nothing held: only the missing records, as before', () => {
    const out = exhaustedRefusal({ kind: 'run', units }, 3);
    expect(out.unmet.map((u) => u.code)).toEqual(['record-missing']);
    expect(out.next).toBe('still missing records after 3 rounds: see the runs of this gate');
  });
});
