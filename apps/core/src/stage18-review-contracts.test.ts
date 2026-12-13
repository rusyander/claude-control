import { parseCommand } from '@agentdeck/contracts/core/commands';
import { dataSchemaFor, grantedRouteSchema } from '@agentdeck/contracts/core/journal';
import { describe, expect, it } from 'vitest';

/** Контракты этапа 18, поправленные разбором (F-110, F-427, F-428). */

const ID = '01920000-0000-7000-8000-00000000c121';
const ID2 = '01920000-0000-7000-8000-00000000c122';
const HASH = 'a'.repeat(64);

describe('set-route roles (F-110)', () => {
  const triple = (roles?: string[]) => ({
    adapter: 'claude',
    route: { kind: 'cli-login', id: 'cli-login:claude' },
    modelPattern: '*',
    ...(roles === undefined ? {} : { roles }),
  });
  const setRoute = (roles?: string[]) =>
    parseCommand({
      cmdId: ID,
      kind: 'set-route',
      target: { taskId: ID2 },
      fields: { scope: 'task', scopeId: ID2, allowedRoutes: [triple(roles)] },
      proof: { nonce: 'n', page: ID },
    });

  it('the command refuses an empty roles list: it would strip the default provider of every role', () => {
    expect(setRoute([]).ok).toBe(false);
  });

  it('no roles field (the court infers them) and a named list pass', () => {
    expect(setRoute().ok).toBe(true);
    expect(setRoute(['cross-review']).ok).toBe(true);
  });

  it('the journal schema still reads an old `roles: []` row', () => {
    expect(grantedRouteSchema.safeParse(triple([])).success).toBe(true);
  });
});

describe('fusion.judged verdict invariant (F-427)', () => {
  const cand = (label: string) => ({
    label,
    stepId: ID,
    adapter: 'claude',
    route: { kind: 'cli-login', id: 'cli-login:claude' },
    model: null,
    planHash: HASH,
    units: 1,
  });
  const row = (over: Record<string, unknown>) => ({
    judgeStepId: ID,
    verdict: 'own',
    picked: null,
    from: [],
    reasons: ['r'],
    candidates: [cand('C1'), cand('C2')],
    failed: [],
    ...over,
  });
  const ok = (over: Record<string, unknown>) =>
    dataSchemaFor(1, 'fusion.judged')!.safeParse(row(over)).success;

  it('accepts what the judge writes for each verdict', () => {
    expect(ok({})).toBe(true);
    expect(ok({ verdict: 'pick', picked: 'C1', from: ['C1'] })).toBe(true);
    expect(ok({ verdict: 'merge', from: ['C1', 'C2'] })).toBe(true);
  });

  it('refuses a verdict whose fields contradict it', () => {
    expect(ok({ verdict: 'pick' })).toBe(false);
    expect(ok({ verdict: 'pick', picked: 'C1', from: ['C2'] })).toBe(false);
    expect(ok({ verdict: 'merge', from: [] })).toBe(false);
    expect(ok({ verdict: 'merge', picked: 'C1', from: ['C1'] })).toBe(false);
    expect(ok({ verdict: 'own', from: ['C1'] })).toBe(false);
    expect(ok({ verdict: 'merge', from: ['C3'] })).toBe(false);
  });

  it('F-330 F-414 refuses an own row with picked, a pick outside the candidates and a merge naming a candidate twice', () => {
    expect(ok({ verdict: 'own', picked: 'C1' })).toBe(false);
    expect(ok({ verdict: 'pick', picked: 'C3', from: ['C3'] })).toBe(false);
    expect(ok({ verdict: 'merge', from: ['C1', 'C1'] })).toBe(false);
    // Контроль: тот же слияние из двух разных кандидатов принято.
    expect(ok({ verdict: 'merge', from: ['C1', 'C2'] })).toBe(true);
  });
});
