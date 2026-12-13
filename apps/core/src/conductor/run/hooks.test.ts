import { describe, expect, it } from 'vitest';
import { finalGate, postStep } from './hooks.ts';
import type { ConductorHooks, HookVerdict, StepCtx, UnitCtx } from './hooks.types.ts';

const STEP = { stepId: 's1' } as StepCtx;
const REFUSAL: HookVerdict = { ok: false, stop: 'step', code: 'ownership', reason: 'outside' };

describe('postStep hooks (F-33)', () => {
  it('F-199 a refusal stops the walk: no later zone runs on a step that is already refused', async () => {
    const ran: string[] = [];
    const hooks: ConductorHooks[] = [
      {
        postStep: async () => {
          ran.push('first');
          return { verdict: { ok: true }, facts: { a: 1 } };
        },
      },
      {
        postStep: async () => {
          ran.push('refusing');
          return { verdict: REFUSAL, facts: { b: 2 } };
        },
      },
      {
        postStep: async () => {
          ran.push('expensive');
          return { verdict: { ok: true }, facts: { c: 3 } };
        },
      },
    ];
    const got = await postStep(hooks, STEP, null);
    expect(ran).toEqual(['first', 'refusing']);
    expect(got.verdict).toEqual(REFUSAL);
    expect(got.facts).toEqual({ a: 1, b: 2 });
  });

  it('every green zone adds its facts; a zone gets the step and the claim only (F-283: no verdict argument)', async () => {
    const args: number[] = [];
    const hooks: ConductorHooks[] = [
      { postStep: async () => ({ verdict: { ok: true }, facts: { a: 1 } }) },
      {
        postStep: async (...given: unknown[]) => {
          args.push(given.length);
          return { verdict: { ok: true }, facts: { b: 2 } };
        },
      },
    ];
    const got = await postStep(hooks, STEP, null);
    expect(args).toEqual([2]);
    expect(got.verdict).toEqual({ ok: true });
    expect(got.facts).toEqual({ a: 1, b: 2 });
  });
});

describe('finalGate hooks (F-284)', () => {
  const UNIT = { unitId: 'u1' } as UnitCtx;

  it('a refusal does not stop the walk: every gate runs, the first refusal is the verdict, the first composition id stays', async () => {
    const ran: string[] = [];
    const priors: (string | null | undefined)[] = [];
    const gate =
      (
        name: string,
        verdict: HookVerdict,
        compositionId: string | null,
      ): ConductorHooks['onFinalGate'] =>
      async (_u, prior) => {
        ran.push(name);
        priors.push(prior?.compositionId);
        return { verdict, compositionId };
      };
    const got = await finalGate(
      [
        { onFinalGate: gate('first', { ok: true }, 'c1') },
        { onFinalGate: gate('refusing', REFUSAL, null) },
        { onFinalGate: gate('late', { ok: true }, 'c3') },
      ],
      UNIT,
    );
    expect(ran).toEqual(['first', 'refusing', 'late']);
    // Поздний крючок видит состав раннего, хотя шаг уже отказан.
    expect(priors).toEqual([null, 'c1', 'c1']);
    expect(got.verdict).toEqual(REFUSAL);
    expect(got.compositionId).toBe('c1');
  });
});
