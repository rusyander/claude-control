import { describe, expect, it } from 'vitest';
import type { CommandEnvelope } from '@agentdeck/contracts/core/commands';
import type { Scenario } from '@agentdeck/contracts/core/scenario';
import type { LiveTask } from '../../journal/resume.ts';
import { readJournalLines } from '../../journal/read-lines.ts';
import { newId } from '../../lib/ids/uuidv7.ts';
import { commandEnv } from '../commands/__fixtures__/command-env.ts';
import { applySetRoute } from '../commands/set-route.ts';
import { presetStep } from '../scenario/presets.ts';
import { ROUTE, stand, type Stand } from './__fixtures__/run-harness.ts';
import type { RunEconomy } from './run.types.ts';

type AllowedRoute = typeof ROUTE;

/** `set-route` настоящим применителем: набор задачи становится `[route]` (маршрут добавлен после старта). */
async function applyRoute(s: Stand, route: AllowedRoute): Promise<void> {
  const cmdId = newId();
  const fields = { scope: 'task', scopeId: s.taskId, allowedRoutes: [ROUTE, route] };
  s.task.append({
    kind: 'command.received',
    actor: 'human:panel',
    cmdId,
    data: {
      kind: 'set-route',
      target: { taskId: s.taskId },
      expectSeq: null,
      fields,
      proof: { token: 'core', nonce: 'absent', peer: 'clear', signature: 'absent' },
    } as never,
  });
  const kinds: Record<string, 'cli-login' | 'api-key'> = {
    [ROUTE.route.id]: 'cli-login',
    [route.route.id]: 'api-key',
  };
  const envelope = {
    cmdId,
    kind: 'set-route',
    target: { taskId: s.taskId },
    expectSeq: null,
    fields,
  };
  await applySetRoute(s.task, envelope as unknown as CommandEnvelope, {
    ...commandEnv(),
    routes: () => ({ routeOf: (id) => (kinds[id] ? { kind: kinds[id] } : undefined) }),
  });
}

/**
 * F-123 (остаток): исполнитель ждёт готовности экономики ОДИН раз, до первого `routingEnv` задачи.
 * Маршрут, добавленный конфигом после загрузки, иначе судился бы по «ещё не прочитано» и слот
 * слияния закрывался отказом без повтора. Цикл и журнал настоящие; подделана только экономика.
 */

function fix(): Scenario {
  const step = presetStep('fix', 'fix', 'Фикс', []);
  return { id: 'econ-ready', version: 1, title: 't', steps: [step] };
}

/** Экономика стенда: журнал вызовов, `ready` — чем его заменит тест. */
function economy(ready: RunEconomy['ready'], readyMs?: number) {
  const calls: string[] = [];
  const econ: RunEconomy = {
    windows: () => [],
    routingEnv: () => {
      calls.push('routingEnv');
      return { windows: [] };
    },
    ...(ready
      ? {
          ready: async (task) => {
            calls.push('ready');
            await ready(task);
            calls.push('ready-done');
          },
        }
      : {}),
    ...(readyMs !== undefined ? { readyMs } : {}),
    recheckMs: 10,
  };
  return { econ, calls };
}

describe('conductor loop: economy readiness before the first routing env (F-123)', () => {
  it('routingEnv is not asked while ready is pending; once it settles the step runs, ready asked once', async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { econ, calls } = economy(() => gate);
    // Два шага: «ready перед каждым шагом» дало бы здесь два вызова (F-292).
    const two: Scenario = {
      id: 'econ-ready-two',
      version: 1,
      title: 't',
      steps: [presetStep('fix', 'fix', 'Фикс', []), presetStep('fix2', 'fix', 'Фикс 2', ['fix'])],
    };
    const s = await stand(two, { economy: econ });
    await new Promise((r) => setTimeout(r, 120));
    expect(calls).toEqual(['ready']);
    expect(s.port.opened).toHaveLength(0);
    release();
    await s.until((t) => t.state.ended !== null);
    expect(s.task.state.ended).toBe('done');
    expect(s.port.opened.map((o) => o.def.id)).toEqual(['fix', 'fix2']);
    expect(calls.indexOf('routingEnv')).toBeGreaterThan(calls.indexOf('ready-done'));
    expect(calls.filter((c) => c === 'ready')).toHaveLength(1);
    await s.stop();
  });

  it('a ready that never settles holds the task only for its bound; a ready that throws holds it not at all', async () => {
    const hung = economy(() => new Promise<void>(() => undefined), 60);
    const a = await stand(fix(), { economy: hung.econ });
    await a.until((t) => t.state.ended !== null);
    expect(a.task.state.ended).toBe('done');
    expect(hung.calls).toContain('routingEnv');
    expect(hung.calls).not.toContain('ready-done');
    await a.stop();

    const broken = economy(() => Promise.reject(new Error('read failed')));
    const b = await stand(fix(), { economy: broken.econ });
    await b.until((t) => t.state.ended !== null);
    expect(b.task.state.ended).toBe('done');
    await b.stop();
  });

  it('a route added by set-route after the start is read before the next routingEnv: ready is asked again once the set changed (F-137)', async () => {
    const own = {
      adapter: 'claude',
      route: { kind: 'api-key' as const, id: 'api-key:endpoint:own' },
      modelPattern: '*',
    };
    const work: Scenario = {
      id: 'econ-ready-route',
      version: 1,
      title: 't',
      steps: [presetStep('work', 'work', 'Работа', [])],
    };
    const { econ, calls } = economy(() => Promise.resolve());
    let changed = false;
    const ref: { stand?: Stand } = {};
    const s = await stand(work, { model: { 'work:0': 'silent' }, economy: econ }, [
      {
        postStep: async (step) => {
          if (step.def.id === 'work' && step.round === 0 && !changed && ref.stand) {
            changed = true;
            await applyRoute(ref.stand, own);
          }
          return { verdict: { ok: true }, facts: {} };
        },
      },
    ]);
    ref.stand = s;
    await s.run.idle();
    expect(changed).toBe(true);
    // Первый круг: ready один раз (набор задачи), затем маршрут добавлен — второй ready до суда повтора.
    expect(calls.filter((c) => c === 'ready')).toHaveLength(2);
    const secondReady = calls.lastIndexOf('ready-done');
    expect(calls.slice(secondReady + 1)).toContain('routingEnv');
    expect(calls.indexOf('routingEnv', secondReady)).toBeGreaterThan(secondReady);
    await s.stop();
  });

  describe('a fusion slot whose route models are not read yet waits instead of being refused (F-137)', () => {
    const own = {
      adapter: 'claude',
      route: { kind: 'api-key' as const, id: 'api-key:endpoint:own' },
      modelPattern: '*',
      roles: ['plan' as const],
    };
    const candidate: Scenario = {
      id: 'econ-ready-fusion',
      version: 1,
      title: 't',
      steps: [presetStep('plan-fusion-1', 'plan', 'Кандидат', [])],
    };
    /** Задача класса L с закреплённым слиянием: слот 1 — маршрут `own`; без этого кандидат пропускается. */
    const fusionStand = (econ: RunEconomy) => ({
      routes: [ROUTE, own],
      lead: { profile: 'balanced' as const, class: 'L' as const, fusion: true as const },
      defaultAdapter: 'claude',
      economy: econ,
      before: (task: LiveTask) =>
        task.append({
          kind: 'decision',
          actor: 'core',
          data: {
            decisionId: newId(),
            class: 'classify',
            inputs: [],
            facts: [],
            numbers: {},
            reasons: [],
            output: { class: 'L', signals: { checkCovered: true } },
          },
        }),
    });
    /** Экономика, у которой список моделей маршрута слота читается только к `readsAt`-му вопросу готовности. */
    function slotEconomy(readsAt: number) {
      const asked: string[] = [];
      let served: string[] | null = null;
      let readies = 0;
      const econ: RunEconomy = {
        windows: () => [],
        routingEnv: () => ({
          windows: [],
          tier: { servedModels: () => served },
          step: () => ({ fusionSlot: { slot: 1, route: own } }),
        }),
        ready: async () => {
          readies += 1;
          asked.push(`ready-${readies}`);
          // Первое чтение дольше предела: `economyReady` отпускает его по `readyMs`.
          if (readies < readsAt) return new Promise<void>(() => undefined);
          served = ['qwen-coder'];
          return undefined;
        },
        readyMs: 40,
        recheckMs: 10,
      };
      return { econ, asked };
    }

    it('the first wait runs out, the slot waits once more, the read ends, the candidate opens its session', async () => {
      const { econ, asked } = slotEconomy(2);
      const s = await stand(candidate, fusionStand(econ));
      await s.until((t) => t.state.ended !== null);
      expect(asked).toEqual(['ready-1', 'ready-2']);
      expect(s.port.opened.map((o) => o.def.id)).toEqual(['plan-fusion-1']);
      expect(Object.values(s.task.state.steps).some((x) => x.state === 'failed')).toBe(false);
      await s.stop();
    });

    it('a read that stays unfinished past the waits still closes the slot no-route, naming the unread list', async () => {
      const { econ, asked } = slotEconomy(99);
      const s = await stand(candidate, fusionStand(econ));
      await s.until((t) => Object.values(t.state.steps).some((x) => x.state === 'failed'));
      expect(asked.length).toBeLessThanOrEqual(3);
      expect(s.port.opened).toHaveLength(0);
      const ended = readJournalLines(s.dir, s.taskId).lines.find((l) => l.kind === 'step.ended');
      expect(JSON.stringify(ended?.data)).toContain('not read yet');
      await s.stop();
    });

    it('a stop while the slot waits for an unread model list ends the wait at once, not after readyMs (F-137)', async () => {
      // Первая готовность (круга цикла) кончается сразу; чтение слота не кончается, предел 30 с:
      // ожидание слота в исполнителе держит только своя остановка. Круг цикла остановка и так
      // отпускает (F-294) — здесь проверяется именно `perform`, через `ctxFor` настоящего цикла.
      const { econ } = slotEconomy(99);
      const asked: string[] = [];
      const long: RunEconomy = {
        ...econ,
        ready: (): Promise<void> => {
          asked.push(`ready-${asked.length + 1}`);
          return asked.length === 1 ? Promise.resolve() : new Promise<void>(() => undefined);
        },
        readyMs: 30_000,
      };
      const s = await stand(candidate, fusionStand(long));
      await s.until(() => asked.length >= 2);
      const started = Date.now();
      await s.stop();
      expect(Date.now() - started).toBeLessThan(2_000);
      // Остановка отпустила ожидание слота, и второго ожидания не началось.
      expect(asked).toEqual(['ready-1', 'ready-2']);
      expect(s.port.opened).toHaveLength(0);
    });
  });

  it('stop does not wait for a pending ready: the loop leaves the wait at once (F-294)', async () => {
    const hung = economy(() => new Promise<void>(() => undefined), 60_000);
    const s = await stand(fix(), { economy: hung.econ });
    await new Promise((r) => setTimeout(r, 60));
    expect(hung.calls).toEqual(['ready']);
    const started = Date.now();
    await s.stop();
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it('an economy without ready asks routingEnv at once (nothing waits)', async () => {
    const { econ, calls } = economy(undefined);
    const s = await stand(fix(), { economy: econ });
    await s.until((t) => t.state.ended !== null);
    expect(calls).not.toContain('ready');
    expect(calls).toContain('routingEnv');
    await s.stop();
  });
});
