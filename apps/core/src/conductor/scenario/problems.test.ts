import { describe, expect, it } from 'vitest';
import type { Scenario } from '@agentdeck/contracts/core/scenario';
import { planScenarioEdit } from './edit.ts';
import { parseScenarioText } from './library.ts';
import { overlayScenario } from './overlay.ts';
import { PRESETS } from './presets.ts';
import { reservedIdProblems, scenarioProblemsOf } from './problems.ts';

/**
 * F-101, F-102: `hand-off-<n>` и `plan-fusion-<k>` выдаёт ядро; шаг автора с таким id подменял
 * определение передачи или выпадал из обхода единицы без следа.
 */

const base = PRESETS.find((p) => p.id === 'feature') as Scenario;
const last = base.steps[base.steps.length - 1];
const withStep = (id: string): Scenario => ({
  ...base,
  id: 'mine',
  steps: [
    ...base.steps,
    {
      ...(base.steps.find((s) => s.kind === 'custom') ?? last),
      id,
      kind: 'custom',
      after: [last?.id],
    } as never,
  ],
});

describe('step ids reserved for core-derived steps', () => {
  it('names hand-off-<n> and plan-fusion-<k>, nothing else (hand-off-notes, hand-off-0, plan-fusion-10 stay free)', () => {
    for (const id of ['hand-off-1', 'hand-off-99999', 'plan-fusion-2'])
      expect(reservedIdProblems(withStep(id))).toEqual([
        expect.stringContaining(`${id}: step id is reserved`),
      ]);
    for (const id of [
      'hand-off-notes',
      'hand-off-0',
      'hand-off-100000',
      'plan-fusion-10',
      'plan-fusion',
    ])
      expect(reservedIdProblems(withStep(id))).toEqual([]);
    expect(scenarioProblemsOf(base)).toEqual([]);
  });

  it('a library file with such a step is invalid with the named reason, a clean one reads', () => {
    const bad = parseScenarioText(JSON.stringify(withStep('hand-off-1')));
    expect(bad).toMatchObject({ ok: false });
    expect(!bad.ok && bad.reason).toContain('hand-off-1: step id is reserved');
    expect(parseScenarioText(JSON.stringify(withStep('hand-off-notes')))).toMatchObject({
      ok: true,
    });
  });

  it('an edit that adds such a step is refused invalid-scenario', () => {
    const edited = { ...withStep('plan-fusion-2'), version: 2 };
    const plan = planScenarioEdit({ id: 'mine', version: 1 }, 1, {
      scenario: edited,
      baseVersion: 1,
    } as never);
    expect(plan).toMatchObject({ ok: false, code: 'invalid-scenario' });
  });

  it('a base scenario that carries one is refused by the overlay, naming the rule', () => {
    const got = overlayScenario(withStep('hand-off-2'), []);
    expect(got.refused).toBe(true);
    expect(got.rejected.map((r) => r.reason).join(' ')).toContain(
      'hand-off-2: step id is reserved',
    );
  });
});
