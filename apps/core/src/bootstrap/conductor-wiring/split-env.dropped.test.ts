import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { createAdapterRegistry } from '../../adapters/index.ts';
import { tempDir } from '../../journal/__fixtures__/journal-harness.ts';
import { layoutOf } from '../../platform/core-home.ts';
import { createCliLoginRoute } from '../../routes/cli-login/cli-login.ts';
import { createRouteRegistry } from '../../routes/registry.ts';
import type { SessionRoad } from '../session-road.ts';
import type { ConductorWiringDeps } from './conductor-wiring.types.ts';

/**
 * Строка настройки, которую набор запуска не взял (F-113), не молчит в журнале ядра: среда деления
 * пишет по строке `launch-routes-dropped` с источником, переходником, маршрутом и причиной. Настройка
 * ведущего подделана на границе чтения конфига; набор и отброшенные строки — настоящие.
 */

vi.mock('../../conductor/classify/index.ts', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../conductor/classify/index.ts')>();
  return {
    ...real,
    leadConfigOf: () => ({
      section: {
        defaults: {
          delegation: {
            enabled: true,
            allow: [{ adapter: 'qwen', route: 'api-key:anthropic', roles: ['mechanical'] }],
          },
        },
      },
    }),
  };
});

const { splitEnvFor } = await import('./split.ts');

describe('split env: a dropped settings row is named in the core log (F-113)', () => {
  it('a paid-route delegation row yields exactly one launch-routes-dropped note', () => {
    const notes: { event: string; data: Record<string, unknown> }[] = [];
    const deps = {
      layout: layoutOf(join(tempDir('split-env-dropped-'), 'home')),
      road: {} as SessionRoad,
      adapters: createAdapterRegistry(),
      routes: createRouteRegistry([
        createCliLoginRoute({ id: 'claude' }),
        createCliLoginRoute({ id: 'qwen' }),
        {
          id: 'api-key:anthropic',
          kind: 'api-key',
          caps: { dialects: [] },
        } as unknown as ReturnType<typeof createCliLoginRoute>,
      ]),
      note: (event: string, data: Record<string, unknown>) => void notes.push({ event, data }),
    } as unknown as ConductorWiringDeps;
    const set = splitEnvFor(deps).allowedRoutes(undefined);
    expect(set.routes.some((r) => r.route.id === 'api-key:anthropic')).toBe(false);
    expect(notes).toEqual([
      {
        event: 'launch-routes-dropped',
        data: {
          source: 'delegation',
          adapter: 'qwen',
          route: 'api-key:anthropic',
          reason: 'paid-route',
        },
      },
    ]);
  });
});
