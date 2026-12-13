import type { BoardEntry } from '@agentdeck/contracts/core/board';
import type { WindowDecision } from '@agentdeck/contracts/core/economy';
import { describe, expect, it } from 'vitest';
import type { ContourPolicy } from '../../policy/resolve/resolve.types.ts';
import type { SplitEnv } from '../estimate/estimate.types.ts';
import { routeVerdict, type RouteDeps } from './route.ts';

/**
 * Суд окна головы очереди (F-44): тот же набор, что у суда шага созданной задачи, — после
 * обязательного контура. Окно вендорского маршрута, по которому задача не пойдёт, старт не держит;
 * шлюз, который лежит, старт не пускает.
 */

const VENDOR = {
  adapter: 'claude',
  route: { kind: 'cli-login' as const, id: 'cli-login:claude' },
  modelPattern: '*',
};
const SECOND = {
  adapter: 'qwen',
  route: { kind: 'cli-login' as const, id: 'cli-login:qwen' },
  modelPattern: '*',
};

const entry = {
  entryId: 'e1',
  preset: 'lead',
  launch: { kind: 'text', text: 't' },
} as unknown as BoardEntry;

const verdict = (routeId: string, v: WindowDecision['verdict']): WindowDecision => ({
  routeId,
  limitKind: 'window',
  verdict: v,
  defer: [],
  resumeAt: null,
  reasons: [],
});

function deps(
  refused: readonly string[],
  contour: ContourPolicy | undefined,
  extra: { defaultAdapter?: string; routes?: (typeof VENDOR)[] } = {},
): RouteDeps {
  const env = {
    allowedRoutes: () => ({
      routes: extra.routes ?? [VENDOR],
      level: 2,
      ...(extra.defaultAdapter ? { defaultAdapter: extra.defaultAdapter } : {}),
    }),
  } as unknown as SplitEnv;
  return {
    split: () => env,
    linkWired: () => true,
    decide: (routeId) => (refused.includes(routeId) ? [verdict(routeId, 'refused')] : []),
    ladders: {},
    now: () => 0,
    ...(contour ? { contour: () => contour } : {}),
  };
}

const CORP = (gateway: ContourPolicy['gateway']): ContourPolicy => ({
  contourId: 'corp',
  mode: 'required',
  gateway,
});

describe('routeVerdict under a required contour (F-44)', () => {
  it('the vendor window refused but the task goes through the gateway → go', () => {
    expect(routeVerdict(entry, deps(['cli-login:claude'], CORP('up')))).toEqual({ go: true });
  });

  it('the gateway window refused → hold', () => {
    const got = routeVerdict(entry, deps(['gateway:corp'], CORP('up')));
    expect(got).toHaveProperty('hold');
  });

  it('the gateway is down → hold with the contour reason, never go', () => {
    const got = routeVerdict(entry, deps([], CORP('down')));
    expect(got).toHaveProperty('hold');
    expect((got as { hold: string }).hold).toMatch(
      /contour corp is required and its gateway is down/,
    );
  });

  it('no contour → the vendor window refused still holds the start (unchanged)', () => {
    expect(routeVerdict(entry, deps(['cli-login:claude'], undefined))).toHaveProperty('hold');
  });

  it('the window of the foreign second-review CLI does not hold the start of the work on D', () => {
    const got = routeVerdict(
      entry,
      deps(['cli-login:qwen'], undefined, { defaultAdapter: 'claude', routes: [VENDOR, SECOND] }),
    );
    expect(got).toEqual({ go: true });
  });
});
