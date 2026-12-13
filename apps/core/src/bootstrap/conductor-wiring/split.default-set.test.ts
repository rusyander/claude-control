import { join } from 'node:path';
import type { WindowDecision } from '@agentdeck/contracts/core/economy';
import { describe, expect, it } from 'vitest';
import { createAdapterRegistry } from '../../adapters/index.ts';
import { createTaskRegistry } from '../../conductor/tasks.ts';
import { decideTier } from '../../economy/tier.ts';
import type { TierInput } from '../../economy/tier.types.ts';
import { deps as journalDeps, tempDir } from '../../journal/__fixtures__/journal-harness.ts';
import { layoutOf } from '../../platform/core-home.ts';
import { createCliLoginRoute } from '../../routes/cli-login/cli-login.ts';
import { createRouteRegistry } from '../../routes/registry.ts';
import { laddersOf } from '../economy-wiring/ladders.ts';
import type { SessionRoad } from '../session-road.ts';
import { buildVerifierWiring } from '../verifier-wiring/index.ts';
import type { ConductorWiringDeps } from './conductor-wiring.types.ts';
import { splitEnvFor } from './split.ts';

/**
 * Набор маршрутов новой задачи по умолчанию (этап 18, G9; спецификация 11 §Policy: выбор запуска +
 * вход этого CLI). До этапа в набор каждой задачи попадал вход КАЖДОГО CLI с входом, и работу на
 * Claude держали только равенство цены и порядок реестра: окно Claude отказало — шаг работы уходил
 * на Qwen. Теперь набор = провайдер по умолчанию со всеми ролями + прочие CLI с входом только для
 * второго ревью (Z15 продолжает работать). Набор берётся тем же путём, что у оценки
 * (`splitEnvFor(deps).allowedRoutes()`), и судится тем же `decideTier`.
 */

const TASK = '01920000-0000-7000-8000-0000000000a1';
const UNIT = '01920000-0000-7000-8000-0000000000b1';

const refused = (routeId: string): WindowDecision => ({
  routeId,
  limitKind: 'window',
  verdict: 'refused',
  defer: [],
  resumeAt: null,
  reasons: [],
});

function envWithLogins() {
  const layout = layoutOf(join(tempDir('default-set-'), 'home'));
  const registry = createTaskRegistry(layout.tasks, journalDeps());
  const adapters = createAdapterRegistry();
  const deps: ConductorWiringDeps = {
    registry,
    layout,
    verifier: buildVerifierWiring({ registry, layout }),
    road: {} as SessionRoad,
    note: () => undefined,
    loop: false,
    adapters,
    routes: createRouteRegistry([
      createCliLoginRoute({ id: 'claude' }),
      createCliLoginRoute({ id: 'qwen' }),
    ]),
  };
  return { env: splitEnvFor(deps), adapters, close: () => registry.closeAll() };
}

describe('stage 18 default allowed set (G9, spec 11 §Policy)', () => {
  it('task launched on Claude with qwen logged in: a work step never picks qwen, even when the claude window refuses', () => {
    const { env, adapters, close } = envWithLogins();
    try {
      const launch = env.allowedRoutes() as ReturnType<typeof env.allowedRoutes> & {
        defaultAdapter?: string;
      };
      const step = (over: Partial<TierInput>) =>
        decideTier({
          taskId: TASK,
          unitId: UNIT,
          stepId: null,
          stepModel: { tier: 'ceiling' },
          allowed: launch.routes,
          ceiling: null,
          overrides: [],
          stepKind: 'implement',
          stepChecks: { mid: 'narrow', required: [] },
          ladders: laddersOf(adapters),
          windows: [refused('cli-login:claude')],
          stepClass: 'work',
          ...(launch.defaultAdapter ? { defaultAdapter: launch.defaultAdapter } : {}),
          ...over,
        } as TierInput);
      for (const role of ['implement', 'mechanical', 'plan'] as const) {
        const got = step({ role });
        expect(got.ok ? `${role} → ${got.adapter}` : `${role} refused`).toBe(`${role} refused`);
        expect(got.reasons.join('\n')).toMatch(/cli-login:qwen.*cross-review only/);
      }
      // Та же задача без окна идёт на Claude: набор не потерял провайдера по умолчанию.
      const free = step({ role: 'implement', windows: [] });
      expect(free.ok && free.adapter).toBe('claude');
    } finally {
      close();
    }
  });

  it('the second review still runs on qwen: its login is granted cross-review (Z15)', () => {
    const { env, adapters, close } = envWithLogins();
    try {
      const launch = env.allowedRoutes() as ReturnType<typeof env.allowedRoutes> & {
        defaultAdapter?: string;
      };
      const got = decideTier({
        taskId: TASK,
        unitId: UNIT,
        stepId: null,
        stepModel: { tier: 'ceiling' },
        allowed: launch.routes,
        ceiling: null,
        overrides: [],
        stepKind: 'review',
        role: 'review',
        ladders: laddersOf(adapters),
        avoidAdapter: 'claude',
        ...(launch.defaultAdapter ? { defaultAdapter: launch.defaultAdapter } : {}),
      } as TierInput);
      expect(got.ok && got.adapter).toBe('qwen');
    } finally {
      close();
    }
  });
});
