import { describe, expect, it } from 'vitest';
import type { JournalDataV1, JournalLine } from '@agentdeck/contracts/core/journal';
import type { Route } from '@agentdeck/contracts/core/routes';
import type { Scenario } from '@agentdeck/contracts/core/scenario';
import { createRunEconomy } from '../../bootstrap/economy-wiring/continuation.ts';
import { WindowBook } from '../../economy/window/index.ts';
import { readJournalLines } from '../../journal/read-lines.ts';
import { createCliLoginRoute } from '../../routes/cli-login/cli-login.ts';
import { createLiveRouteRegistry } from '../../routes/registry.ts';
import { presetStep } from '../scenario/presets.ts';
import { FakePort, stand, type Script, type Stand } from './__fixtures__/run-harness.ts';
import type { StepCtx } from './run.types.ts';

/**
 * Реестр маршрутов ядра — вход суда `tier` на живом пути (`createRunEconomy({ routes })` →
 * `RoutingEnv.tier.registry`), на настоящем цикле и журнале; подделана только сессия модели.
 * Маршрут, снятый с конфига посреди задачи (живой реестр, `replace`), суд следующего шага не
 * выбирает: берёт другой маршрут набора или кончает шаг `no-route` с названной причиной. Свойства
 * выбранного маршрута (`caps`) доходят до решения: число `offline` в журнале.
 */

const CLAUDE_ROUTE: Route = createCliLoginRoute({ id: 'claude' });
const CODEX_ROUTE: Route = createCliLoginRoute({ id: 'codex' });

const allowed = (r: Route, adapter: string) =>
  ({
    adapter,
    route: { kind: r.kind, id: r.id },
    modelPattern: '*',
  }) as JournalDataV1['task.created']['allowedRoutes'][number];

const CLAUDE = allowed(CLAUDE_ROUTE, 'claude');
const CODEX = allowed(CODEX_ROUTE, 'codex');

const TWO: Scenario = {
  id: 'route-registry',
  version: 1,
  title: 't',
  steps: [presetStep('work', 'work', 'Работа', []), presetStep('next', 'work', 'Дальше', ['work'])],
};

const lines = (s: Stand): JournalLine[] => readJournalLines(s.dir, s.taskId).lines;

/** Решения `tier` по шагу сценария, в порядке журнала. */
function tierOf(s: Stand, def: string): JournalDataV1['decision'][] {
  const out: JournalDataV1['decision'][] = [];
  for (const l of lines(s)) {
    if (l.kind !== 'decision' || !l.stepId) continue;
    const d = (l as JournalLine<'decision'>).data;
    if (d.class === 'tier' && s.task.state.steps[l.stepId]?.stepDefId === def) out.push(d);
  }
  return out;
}

/** Задача из двух шагов; пока идёт первый, конфиг маршрутов меняется на `after`. */
async function removedMidTask(
  routes: JournalDataV1['task.created']['allowedRoutes'],
  after: readonly Route[],
): Promise<Stand> {
  const live = createLiveRouteRegistry([CLAUDE_ROUTE, CODEX_ROUTE]);
  /** Сессия первого шага открыта — конфиг маршрутов перечитан с другим набором. */
  class ReloadPort extends FakePort {
    override open(ctx: StepCtx, brief: unknown, on: Parameters<FakePort['open']>[2]) {
      if (this.opened.length === 0) live.replace(after);
      return super.open(ctx, brief, on);
    }
  }
  const s = await stand(TWO, {
    routes,
    journalSessions: true,
    economy: createRunEconomy({
      windows: new WindowBook(),
      now: () => 1_000,
      routes: () => live,
    }),
    portOf: (script: Script) => new ReloadPort(script),
  });
  await s.until(
    (t) => Object.values(t.state.steps).some((st) => st.stepDefId === 'next' && st.outcome),
    10_000,
  );
  return s;
}

describe('route registry on the live tier path (createRunEconomy routes)', () => {
  it('a route removed from the registry mid-task is not picked: the next step goes to codex, reason named', async () => {
    const s = await removedMidTask([CLAUDE, CODEX], [CODEX_ROUTE]);
    const [first] = tierOf(s, 'work');
    expect(first!.output).toMatchObject({ adapter: 'claude', route: 'cli-login:claude' });
    const [next] = tierOf(s, 'next');
    expect(next!.output).toMatchObject({ adapter: 'codex', route: 'cli-login:codex' });
    expect(next!.reasons).toContain('route claude/cli-login:claude/* is not in the route registry');
    await s.stop();
  });

  it('every route of the set removed mid-task: the next step ends no-route, not in the route registry', async () => {
    const s = await removedMidTask([CLAUDE], []);
    const next = Object.values(s.task.state.steps).find((st) => st.stepDefId === 'next')!;
    expect(next.reason).toMatch(
      /^no-route: .*route claude\/cli-login:claude\/\* is not in the route registry/,
    );
    expect(s.port.opened).toHaveLength(1);
    await s.stop();
  });

  it('caps of the picked route reach the live decision: numbers.offline follows the registry caps, both ways (F-279)', async () => {
    // Вход CLI по виду не офлайн (0 и без реестра); реестр, перечитанный посреди задачи, назвал
    // тот же маршрут офлайн — число второго шага обязано его выдать, иначе реестр до решения не дошёл.
    const offlineClaude: Route = {
      ...CLAUDE_ROUTE,
      caps: { ...CLAUDE_ROUTE.caps, offline: true },
    };
    const s = await removedMidTask([CLAUDE, CODEX], [offlineClaude, CODEX_ROUTE]);
    const [first] = tierOf(s, 'work');
    expect(first!.output).toMatchObject({ route: 'cli-login:claude' });
    expect(first!.numbers.offline).toBe(0);
    const [next] = tierOf(s, 'next');
    expect(next!.output).toMatchObject({ route: 'cli-login:claude' });
    expect(next!.numbers.offline).toBe(1);
    await s.stop();
  });
});
