import { afterEach, describe, expect, it } from 'vitest';
import type { Scenario } from '@agentdeck/contracts/core/scenario';
import { ESTIMATE_SPLIT_WAIT } from '../next/next.types.ts';
import { presetStep } from '../scenario/presets.ts';
import { stand, type Stand } from './__fixtures__/run-harness.ts';
import type { ConductorHooks } from './run.types.ts';

/**
 * D6: на `ESTIMATE_SPLIT_WAIT` цикл спрашивает крючок `onEstimateWait` РАЗ НА СОСТОЯНИЕ ЖУРНАЛА.
 * Настоящий крючок ведущего (`proposeSoloIfDue`) на отказе пишет строку отказа, и без этой защиты
 * такая строка будила бы цикл, тот снова звал крючок — запись в журнал без конца. Настоящие
 * цикл, журнал и судья `next`; подменены сессия модели и крючок, считающий вызовы.
 */

const EST: Scenario = {
  id: 'estimate-wait-once',
  version: 1,
  title: 't',
  steps: [
    presetStep('recon', 'research', 'Разведка', []),
    presetStep('intake', 'intake', 'Разбор запроса', ['recon']),
    presetStep('plan', 'plan', 'План', ['intake']),
  ],
};

/** Крючок пишет не больше стольких строк: бесконечный повтор виден как лишний счёт, а не зависание. */
const SPIN_CAP = 40;

let s: Stand | undefined;
afterEach(async () => {
  await s?.stop();
  s = undefined;
});

const stepOf = (st: Stand, defId: string): string | undefined =>
  Object.entries(st.task.state.steps).find(([, r]) => r.stepDefId === defId)?.[0];

/** Строка журнала, которую пишет сам крючок или посторонний: ничего не меняет в оценке. */
const stray = (st: Stand): void => {
  st.task.append({
    kind: 'window.state',
    actor: 'core',
    data: { routeId: 'stray', limitKind: 'window', verdict: 'open', resetAt: null },
  });
};

/** Задача на оценке: разведка и разбор сданы, цикл стоит на ожидании деления. */
async function settled(hook: (st: () => Stand) => ConductorHooks, notes: string[]): Promise<Stand> {
  const st = await stand(
    EST,
    {
      estimate: true,
      model: { 'recon:0': 'hold', 'intake:0': 'hold' },
      note: (event) => notes.push(event),
    },
    [hook(() => s!)],
  );
  s = st;
  await st.until(() => st.port.sessions.size === 1);
  st.port.act(stepOf(st, 'recon')!, 'claim');
  await st.until(() => stepOf(st, 'intake') !== undefined);
  // `act` действует на уже открытую сессию шага: шаг начат строкой журнала раньше, чем открыта сессия.
  await st.until(() =>
    [...st.port.sessions.values()].some((x) => x.stepId === stepOf(st, 'intake')),
  );
  st.port.act(stepOf(st, 'intake')!, 'claim');
  expect(await st.run.idle()).toBe(ESTIMATE_SPLIT_WAIT);
  return st;
}

describe('estimate wait hook runs once per journal state (D6)', () => {
  it('a hook that writes a refusal line is asked once; one outside line makes it ask once more', async () => {
    let calls = 0;
    const st = await settled(
      (cur) => ({
        async onEstimateWait() {
          calls += 1;
          if (calls < SPIN_CAP) stray(cur());
        },
      }),
      [],
    );
    expect(calls).toBe(1);
    stray(st);
    st.run.wake();
    expect(await st.run.idle()).toBe(ESTIMATE_SPLIT_WAIT);
    expect(calls).toBe(2);
  });

  it('a hook that writes nothing is asked once per state too', async () => {
    let calls = 0;
    const st = await settled(
      () => ({
        async onEstimateWait() {
          calls += 1;
        },
      }),
      [],
    );
    expect(calls).toBe(1);
    st.run.wake();
    expect(await st.run.idle()).toBe(ESTIMATE_SPLIT_WAIT);
    expect(calls).toBe(1);
    stray(st);
    st.run.wake();
    expect(await st.run.idle()).toBe(ESTIMATE_SPLIT_WAIT);
    expect(calls).toBe(2);
  });

  it('a throwing hook leaves one estimate-wait.failed note per state, not a loop', async () => {
    let calls = 0;
    const notes: string[] = [];
    const st = await settled(
      () => ({
        async onEstimateWait() {
          calls += 1;
          throw new Error('estimate hook down');
        },
      }),
      notes,
    );
    expect(calls).toBe(1);
    expect(notes.filter((n) => n === 'estimate-wait.failed')).toHaveLength(1);
    stray(st);
    st.run.wake();
    expect(await st.run.idle()).toBe(ESTIMATE_SPLIT_WAIT);
    expect(calls).toBe(2);
    expect(notes.filter((n) => n === 'estimate-wait.failed')).toHaveLength(2);
  });
});
