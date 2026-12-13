import { describe, expect, it } from 'vitest';
import type { JournalKind, JournalLine } from '@agentdeck/contracts/core/journal';
import { newId } from '../../lib/ids/uuidv7.ts';
import { CREATED } from '../__fixtures__/journal-harness.ts';
import { initialState, reduce } from './reduce.ts';
import { REDUCER_VERSION, type TaskFoldState } from './reduce.types.ts';

/**
 * Свёртка v15 (этап 13, прогон ts-s-01): оценка ждёт окна, оставаясь оценкой. `window-wait` в
 * `estimating` ставит флаг `estimateWindow`, `window-reset` и любой другой переход его снимают;
 * пока флаг стоит, рабочее время не идёт (01:119). Журнал без этих строк — ни поля, ни аномалии.
 */

const TASK = newId();
const BOOT = newId();

/** `mono` задаётся явно: между строками — те промежутки, что считает рабочее время. */
function line(seq: number, mono: number, kind: JournalKind, data: unknown): JournalLine {
  return {
    v: 1,
    seq,
    at: 1_000 + mono,
    mono,
    bootId: BOOT,
    taskId: TASK,
    kind,
    actor: 'core',
    data,
  } as JournalLine;
}

const fold = (lines: JournalLine[]): TaskFoldState => lines.reduce(reduce, initialState(TASK));
const move = (seq: number, mono: number, event: string, from: string, to: string) =>
  line(seq, mono, 'task.transition', { taskId: TASK, event, from, to });

const HOUR = 3_600_000;

describe('reduce v15: window wait during the estimate', () => {
  it('window-wait sets the flag and keeps estimating; the wait is not work; window-reset clears it', () => {
    const waiting = fold([
      line(1, 0, 'task.created', CREATED),
      move(2, 0, 'estimate', 'draft', 'estimating'),
      move(3, 1_000, 'window-wait', 'estimating', 'estimating'),
    ]);
    expect(waiting.task).toBe('estimating');
    expect(waiting.estimateWindow).toBe(true);
    expect(waiting.anomalies).toEqual([]);
    expect(waiting.work.activeMs).toBe(1_000);

    const back = [
      move(4, 1_000 + 72 * HOUR, 'window-reset', 'estimating', 'estimating'),
      line(5, 1_000 + 72 * HOUR + 500, 'window.state', {
        routeId: 'r',
        limitKind: 'window',
        verdict: 'open',
        resetAt: null,
      }),
    ].reduce(reduce, waiting);
    expect(back.estimateWindow).toBeUndefined();
    expect(back.task).toBe('estimating');
    // Три дня ожидания не в счёт; полсекунды после выхода — в счёт.
    expect(back.work.activeMs).toBe(1_500);
    expect(back.reducer).toBe(REDUCER_VERSION);
  });

  it('any other task transition clears the flag (cancel while waiting)', () => {
    const state = fold([
      line(1, 0, 'task.created', CREATED),
      move(2, 0, 'estimate', 'draft', 'estimating'),
      move(3, 10, 'window-wait', 'estimating', 'estimating'),
      move(4, 20, 'cancel', 'estimating', 'cancelled'),
    ]);
    expect(state.task).toBe('cancelled');
    expect(state.estimateWindow).toBeUndefined();
  });

  it('window-wait in running still means waiting-window; no flag', () => {
    const state = fold([
      line(1, 0, 'task.created', CREATED),
      move(2, 0, 'launch', 'draft', 'running'),
      move(3, 10, 'window-wait', 'running', 'waiting-window'),
    ]);
    expect(state.task).toBe('waiting-window');
    expect(state.estimateWindow).toBeUndefined();
  });

  it('the reducer version is at least 15 (v16 pins it)', () => {
    expect(REDUCER_VERSION).toBeGreaterThanOrEqual(15);
  });
});
