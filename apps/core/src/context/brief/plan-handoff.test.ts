import { describe, expect, it } from 'vitest';
import { BriefOverBudget, buildBrief } from './brief.ts';
import {
  PLAN_HANDOFF_BYTES,
  PLAN_LISTED,
  PLAN_PART_BYTES,
  planHandoffPart,
} from './plan-handoff.ts';
import type { PlanHandoffRef } from './sections.types.ts';

/**
 * Передача плана исполнителю (D7): `handoff` шага плана и кусок единицы — в брифе шага работы,
 * длинное режется с пометкой, своя корзина `plan-handoff` (2000 байт) не теснит состояние единицы.
 */

const STEP = '01920000-0000-7000-8000-0000000000a1';

const ref = (over: Partial<PlanHandoffRef> = {}): PlanHandoffRef => ({
  planStepId: STEP,
  handoff: 'Goal: report page. Done when: unit:web green. Out of scope: export.',
  piece: null,
  ...over,
});

const bytes = (s: string) => Buffer.byteLength(s, 'utf8');
const REQUEST_FIRST =
  "Requirements come from the request and outrank this plan: where the plan's files or interface contradict a requirement's words (names, codes, signatures, fields), meet the requirement and say so in the handoff.";
const KIND_WITHOUT_TOTAL = 'custom';

describe('plan handoff part (D7)', () => {
  it('carries the plan step handoff and names the plan step', () => {
    const part = planHandoffPart(ref());
    expect(part).toEqual({
      id: 'plan-handoff',
      from: 'context/brief',
      text: `${REQUEST_FIRST}\nPlan handoff (plan step ${STEP}):\nGoal: report page. Done when: unit:web green. Out of scope: export.`,
    });
  });

  it('the first line says the request outranks the plan; it survives the part budget and an empty plan stays empty', () => {
    const heavy = planHandoffPart(
      ref({
        handoff: 'h'.repeat(PLAN_HANDOFF_BYTES),
        piece: {
          name: 'a',
          check: 'c'.repeat(390),
          acRefs: ['a'.repeat(390)],
          inputs: [{ from: 'b', iface: 'i'.repeat(390) }],
          spec: { files: ['f'.repeat(390)], interface: 'n'.repeat(390) },
        },
      }),
    )!;
    expect(heavy.text.split('\n')[0]).toBe(REQUEST_FIRST);
    expect(heavy.text).toMatch(/\(\d+ more plan lines omitted\.\)$/);
    expect(planHandoffPart(ref({ handoff: null, piece: null }))).toBeNull();
  });

  it('carries the piece of this unit: role, check, requirements, inputs, files, interface', () => {
    const part = planHandoffPart(
      ref({
        piece: {
          name: 'web',
          role: 'implement',
          check: 'unit:web',
          acRefs: ['R2', 'new "r3 by plan"'],
          inputs: [{ from: 'api', iface: 'ReportApi' }],
          spec: { files: ['web/page.ts'], interface: 'export function page(): string' },
        },
      }),
    );
    expect(part?.text.split('\n').slice(3)).toEqual([
      'Your unit in that plan: web (implement)',
      '- check: unit:web',
      '- closes requirements: R2, new "r3 by plan"',
      '- takes: ReportApi from api',
      '- files: web/page.ts',
      '- interface: export function page(): string',
    ]);
  });

  it('a piece without a handoff still reaches the executor; neither → no part', () => {
    const part = planHandoffPart(ref({ handoff: null, piece: { name: 'api', check: 'unit:api' } }));
    expect(part?.text).toBe(`${REQUEST_FIRST}\nYour unit in that plan: api\n- check: unit:api`);
    expect(planHandoffPart(ref({ handoff: '   ', piece: null }))).toBeNull();
  });

  it('the spec check stands in when the piece names none', () => {
    const part = planHandoffPart(
      ref({ handoff: null, piece: { name: 'a', spec: { check: 'unit:a' } } }),
    );
    expect(part?.text).toContain('- check: unit:a');
  });

  it('a long handoff is cut with a marker naming shown and total bytes, never silently', () => {
    const long = 'x'.repeat(PLAN_HANDOFF_BYTES + 500);
    const text = planHandoffPart(ref({ handoff: long }))!.text;
    expect(text).toContain(
      `… (handoff cut at ${PLAN_HANDOFF_BYTES} of ${PLAN_HANDOFF_BYTES + 500} bytes)`,
    );
    expect(text).not.toContain('x'.repeat(PLAN_HANDOFF_BYTES + 1));
  });

  it('a long list names the first entries and counts the rest', () => {
    const files = Array.from({ length: PLAN_LISTED + 3 }, (_, i) => `f${i}.ts`);
    const text = planHandoffPart(
      ref({ handoff: null, piece: { name: 'a', spec: { files } } }),
    )!.text;
    expect(text).toContain(`f${PLAN_LISTED - 1}.ts (+3 more)`);
    expect(text).not.toContain(`f${PLAN_LISTED}.ts`);
  });

  it('lines past the part budget drop whole and are counted; the part fits its bin', () => {
    const text = planHandoffPart(
      ref({
        handoff: 'h'.repeat(PLAN_HANDOFF_BYTES),
        piece: {
          name: 'a',
          check: 'c'.repeat(390),
          acRefs: ['a'.repeat(390)],
          inputs: [{ from: 'b', iface: 'i'.repeat(390) }],
          spec: { files: ['f'.repeat(390)], interface: 'n'.repeat(390) },
        },
      }),
    )!.text;
    expect(text).toMatch(/\(\d+ more plan lines omitted\.\)$/);
    expect(bytes(text)).toBeLessThanOrEqual(PLAN_PART_BYTES + 40);
    expect(() =>
      buildBrief([{ id: 'plan-handoff', text, from: 'context/brief' }], KIND_WITHOUT_TOTAL),
    ).not.toThrow();
  });

  it('own bin: a 2900-byte state handoff plus a full plan part both fit; over 2000 breaks plan-handoff', () => {
    const plan = planHandoffPart(ref({ handoff: 'p'.repeat(PLAN_HANDOFF_BYTES) }))!;
    const placed = buildBrief(
      [{ id: 'handoff', text: 's'.repeat(2900), from: 'x' }, plan],
      KIND_WITHOUT_TOTAL,
    ).placed.map((p) => p.id);
    expect(placed.sort()).toEqual(['handoff', 'plan-handoff']);
    let over: unknown = null;
    try {
      buildBrief([{ id: 'plan-handoff', text: 'q'.repeat(2100), from: 'x' }], KIND_WITHOUT_TOTAL);
    } catch (e) {
      over = e;
    }
    expect(over).toBeInstanceOf(BriefOverBudget);
    expect((over as BriefOverBudget).breaches).toEqual([
      expect.objectContaining({ part: 'plan-handoff', bin: 'plan-handoff', budget: 2000 }),
    ]);
  });
});
