import { describe, expect, it } from 'vitest';
import { codeRemedies } from '../../conductor/next/final-gate-red.ts';
import { composeRefusal } from './wiring.ts';

/**
 * Отказ состава финальной проверки — вердикт шага с условиями по одному (ts-s-01d): по их кодам
 * ядро решает, идёт ли отказ в правку; текст причины прежний — его читают панель и разбор прогона.
 */

describe('composeRefusal: the final gate verdict carries the unmet conditions one by one', () => {
  it('refuse → a step stop with the joined reason and the structured unmet list (codes and subjects)', () => {
    const verdict = composeRefusal({
      kind: 'refuse',
      unmet: [
        { code: 'red-unchanged', subject: 'js:lint:. (defect: красный)', next: 'fix' },
        { code: 'service-env', subject: 'js:test:. (env: нет вердикта)', next: 'env' },
      ],
      next: 'шаг исправления',
    });
    expect(verdict).toEqual({
      ok: false,
      stop: 'step',
      code: 'compose-refused',
      reason:
        'red-unchanged js:lint:. (defect: красный); service-env js:test:. (env: нет вердикта) — шаг исправления',
      unmet: [
        { code: 'red-unchanged', subject: 'js:lint:. (defect: красный)' },
        { code: 'service-env', subject: 'js:test:. (env: нет вердикта)' },
      ],
    });
    expect(codeRemedies(verdict.ok ? undefined : verdict.unmet)).toBe(true);
  });

  it('a run decision (checks still to run) is a plain step stop without conditions: never the fix route', () => {
    const verdict = composeRefusal({ kind: 'run', units: [] });
    expect(verdict).toEqual({ ok: false, stop: 'step', code: 'compose-refused', reason: 'run' });
    expect(codeRemedies(verdict.ok ? undefined : verdict.unmet)).toBe(false);
  });
});
