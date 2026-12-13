import { describe, expect, it } from 'vitest';
import type { LiveTask } from '../../journal/resume.ts';
import { MODEL_SWITCH_SIGNAL, newerModelRow, switchLiveModel } from './model-switch.ts';
import type { LiveSession, SessionPort, StepCtx } from './run.types.ts';

/**
 * Смена модели живой сессии одним вызовом (ре-ревью раунда 2, ⚪-R1): правка, по которой смену уже
 * пробовали, помечена на сессии (`switchedSeq`) — следующий конец хода её не повторяет. Проверка
 * ограничена одним вызовом: без пометки цикл прогона повторял бы смену без конца, и тест его
 * зависал бы, а не краснел.
 */

type Appended = { kind: string; data: { signal: string; severity: string; detail: string } };

function fakeTask(): { task: LiveTask; appended: Appended[] } {
  const appended: Appended[] = [];
  const task = {
    taskId: 'task-1',
    state: { taskId: 'task-1', sessions: {}, overrides: [] },
    append: (line: Appended) => void appended.push(line),
  } as unknown as LiveTask;
  return { task, appended };
}

const step = { stepId: 'step-1', unitId: 'unit-1' } as unknown as StepCtx;
const noPort = {} as SessionPort;
const row = (seq: number) =>
  ({ seq, field: 'model', scope: 'task', scopeId: 'task-1' }) as Parameters<
    typeof switchLiveModel
  >[3];

describe('switchLiveModel — one try per override row', () => {
  it('marks the row as tried on the session and journals one outcome, even when refused before the CLI', async () => {
    const { task, appended } = fakeTask();
    const entry = { sessionId: 'sess-1', openedSeq: 3 } as LiveSession;
    await switchLiveModel(task, step, entry, row(7), noPort);
    expect(entry.switchedSeq).toBe(7);
    expect(appended).toHaveLength(1);
    expect(appended[0]!.data.signal).toBe(MODEL_SWITCH_SIGNAL);
    expect(JSON.parse(appended[0]!.data.detail)).toMatchObject({
      overrideSeq: 7,
      ok: false,
      reason: 'session is not journaled',
    });
  });

  it('a tried row is no longer newer than the session mark: the next turn end finds nothing to switch', async () => {
    const { task } = fakeTask();
    const overrides = [{ seq: 7, field: 'model', scope: 'task', scopeId: 'task-1' }];
    (task.state as unknown as { overrides: unknown[] }).overrides = overrides;
    const entry = { sessionId: 'sess-1', openedSeq: 3 } as LiveSession;
    const first = newerModelRow(task.state, step, entry.switchedSeq ?? entry.openedSeq!);
    expect(first?.seq).toBe(7);
    await switchLiveModel(task, step, entry, first!, noPort);
    expect(newerModelRow(task.state, step, entry.switchedSeq ?? entry.openedSeq!)).toBeUndefined();
  });
});
