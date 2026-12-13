import { describe, expect, it } from 'vitest';
import { stand } from './__fixtures__/run-harness.ts';
import type { ConductorHooks } from './run.types.ts';

/**
 * F-270: красный круг, пойманный растяжкой, закрывается её причиной и хвостом `(superseded: …)`; причина
 * шага режется на 2000 знаках, поэтому сокращается причина растяжки, а хвост — по нему круг
 * узнаётся как перекрытый — остаётся целым.
 */

const FEATURE = { id: 'feature', version: 1 };
const LIMIT = 2000;

/** Круг 0 шага `work` краснеет растяжкой с причиной сверх предела; остальные круги чисты. */
const longTripwire: ConductorHooks = {
  postStep: async (s) =>
    s.def.id === 'work' && s.round === 0
      ? {
          verdict: {
            ok: false,
            stop: 'step',
            code: 'tripwire',
            reason: `tripwire: ${'x'.repeat(3000)}`,
          },
          facts: {},
        }
      : { verdict: { ok: true }, facts: {} },
};

describe('F-270 the reason of a round superseded after a tripwire keeps its tail', () => {
  it('a tripwire reason longer than the step reason limit is clipped, the `(superseded: …)` tail stays whole', async () => {
    const s = await stand(FEATURE, {}, [longTripwire]);
    await s.run.idle();
    const first = Object.values(s.task.state.steps).find(
      (r) => r.stepDefId === 'work' && r.round === 0,
    );
    const reason = first?.reason ?? '';
    expect(reason.length).toBeLessThanOrEqual(LIMIT);
    expect(reason).toMatch(/^tripwire: x+… \(superseded: red, round 1\)$/);
    await s.stop();
  });

  it('a short tripwire reason is kept as is in front of the tail', async () => {
    const short: ConductorHooks = {
      postStep: async (s) =>
        s.def.id === 'work' && s.round === 0
          ? {
              verdict: { ok: false, stop: 'step', code: 'tripwire', reason: 'tripwire: short' },
              facts: {},
            }
          : { verdict: { ok: true }, facts: {} },
    };
    const s = await stand(FEATURE, {}, [short]);
    await s.run.idle();
    const first = Object.values(s.task.state.steps).find(
      (r) => r.stepDefId === 'work' && r.round === 0,
    );
    expect(first?.reason).toBe('tripwire: short (superseded: red, round 1)');
    await s.stop();
  });
});
