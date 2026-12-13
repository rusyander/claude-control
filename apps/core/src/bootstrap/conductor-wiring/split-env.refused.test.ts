import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { tempDir } from '../../journal/__fixtures__/journal-harness.ts';
import { layoutOf } from '../../platform/core-home.ts';
import type { SessionRoad } from '../session-road.ts';
import type { ConductorWiringDeps } from './conductor-wiring.types.ts';

/**
 * Набор маршрутов новой задачи, который решатель отказал (F-206), не уходит в пустой набор молча:
 * среда деления называет отказ в журнале ядра (`launch-routes-refused`) с кодом и причинами.
 * Отказ решателя на входах среды деления недостижим (нет сужений и контура), поэтому набор
 * подделан на границе модуля `launch-routes.ts`; проверяется проводка среды, не сам решатель
 * (его судит `launch-routes.test.ts`).
 */

vi.mock('./launch-routes.ts', async (importOriginal) => {
  const real = await importOriginal<typeof import('./launch-routes.ts')>();
  return {
    ...real,
    launchRouteSet: (input: Parameters<typeof real.launchRouteSet>[0]) =>
      input.delegation.enabled
        ? real.launchRouteSet(input)
        : {
            routes: [],
            level: 2,
            refused: { code: 'not_allowed', reasons: ['test: narrowed to nothing'] },
          },
  };
});

const { splitEnvFor } = await import('./split.ts');

describe('split env: a refused launch route set is named in the core log (F-206)', () => {
  it('allowedRoutes notes launch-routes-refused with the code and reasons and still returns the empty set', () => {
    const notes: { event: string; data: Record<string, unknown> }[] = [];
    const deps = {
      layout: layoutOf(join(tempDir('split-env-refused-'), 'home')),
      road: {} as SessionRoad,
      note: (event: string, data: Record<string, unknown>) => void notes.push({ event, data }),
    } as unknown as ConductorWiringDeps;
    // Тип среды деления отказа не называет — он ездит в наборе для журнала (`LaunchRouteSet`).
    const set = splitEnvFor(deps).allowedRoutes(undefined) as ReturnType<
      typeof import('./launch-routes.ts').launchRouteSet
    >;
    expect(set.routes).toEqual([]);
    expect(set.refused).toEqual({ code: 'not_allowed', reasons: ['test: narrowed to nothing'] });
    expect(notes).toEqual([
      {
        event: 'launch-routes-refused',
        data: { code: 'not_allowed', reasons: ['test: narrowed to nothing'] },
      },
    ]);
  });
});
