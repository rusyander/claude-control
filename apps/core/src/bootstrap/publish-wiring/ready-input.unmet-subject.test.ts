import { describe, expect, it } from 'vitest';
import { UNMET_LINE_BYTES } from '../conductor-wiring/fix-brief.ts';
import { unmetSubject } from './ready-input.ts';

/**
 * Предмет отказа публикации по открытому требованию (real6 G, повторное ревью 🟡1). Строка уходит в
 * бриф правки как `- requirements <предмет> — the requirement has no proven change` под пределом
 * `UNMET_LINE_BYTES`; при обрезке в 160 знаков настоящая причина опровержения теряла всё после шапки
 * (id ревью и цитата требования), и модель правки не видела ни одного файла.
 */

/** Настоящая причина опровержения R6 из журнала real6 (rr-l-01, 06.12), 734 знака. */
const REAL_R6 =
  "refuted by review 01a24b10-fd66-7000-8a1f-3d7ed621c8c8: R6 says 'Код не меняется, правятся только комментарии. Поведение и тесты остаются прежними.' The tree changes runtime test-title strings: estimate.test.ts:69 `describe('estimate numbers from history (03:157)'` → `(03 §Economy)`, plus :116, estimate.placement.test.ts:49, model-tools.test.ts:443, step-done.test.ts:304 and :348, set-model.risk.test.ts:80, edit-scenario.precedence.test.ts:117, state-doc.test.ts:37, run.economy.test.ts:98, :206 and :220. observer/catalog.ts:170 still names 'estimate numbers from history (03:157) > median and …' as a selftest, so observer/catalog.test.ts '(c) every named selftest exists as a test' fails, and pkg:test record 2cad1339…0 is red.";

const briefLine = (subject: string): string =>
  `- requirements ${subject} — the requirement has no proven change`;
const bytes = (s: string): number => Buffer.byteLength(s, 'utf8');

describe('unmetSubject: refusal subject of an open requirement (real6 G)', () => {
  it('the real R6 refutation keeps its first file:line inside the brief line budget', () => {
    const subject = unmetSubject({ ref: 'R6', verdict: 'open', evidence: [], reason: REAL_R6 });
    expect(subject).toContain('estimate.test.ts:69');
    expect(subject.startsWith('R6 (open; refuted by review 01a24b10: ')).toBe(true);
    expect(subject).not.toContain('01a24b10-fd66');
    expect(subject.endsWith('…)')).toBe(true);
    expect(bytes(briefLine(subject))).toBeLessThanOrEqual(UNMET_LINE_BYTES);
  });

  it('a short reason stays whole, only the review id is shortened', () => {
    const reason = 'refuted by review 01a24b10-fd66-7000-8a1f-3d7ed621c8c8: a.ts:3 still throws';
    expect(unmetSubject({ ref: 'R2', verdict: 'open', evidence: [], reason })).toBe(
      'R2 (open; refuted by review 01a24b10: a.ts:3 still throws)',
    );
  });

  it('without a reason the first evidence is clipped by bytes and the rest counted', () => {
    const long = `ж${'я'.repeat(400)}`;
    const subject = unmetSubject({ ref: 'R4', verdict: 'unknown', evidence: [long, 'x', 'y'] });
    expect(subject.startsWith('R4 (unknown; evidence: жя')).toBe(true);
    expect(subject.endsWith('… +2)')).toBe(true);
    expect(bytes(briefLine(subject))).toBeLessThanOrEqual(UNMET_LINE_BYTES);
  });

  it('no reason and no evidence — the bare number, as before', () => {
    expect(unmetSubject({ ref: 'R5', verdict: 'open', evidence: [] })).toBe('R5');
  });
});
