import { describe, expect, it } from 'vitest';
import { readJournalLines } from '../../journal/read-lines.ts';
import { decisionsOf, legacyMaskStand, overLimitAndAnswer } from './__fixtures__/token-ask.ts';
import type { Stand } from './__fixtures__/run-harness.ts';
import { LOOP_NO_PROGRESS_SIGNAL, LOOP_REPEAT_CAP } from './run.ts';

/**
 * Действие без результата повторяется не больше `LOOP_REPEAT_CAP` раз (ts-s-01, 23.11): суд на каждом
 * круге выдавал то же действие, журнал не менялся, цикл крутился без конца. Прежний журнал (настоящая
 * маска без полей-ключей) воспроизводит такой повтор. Теперь цикл называет это строкой `signal`, раз на
 * полосу, и ждёт настоящего события; потолок решений стенда (50) остаётся запасом, а не защитой.
 */

const signalsOf = (s: Stand) =>
  readJournalLines(s.dir, s.taskId).lines.filter(
    (l) => l.kind === 'signal' && (l.data as { signal: string }).signal === LOOP_NO_PROGRESS_SIGNAL,
  );
const pause = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

describe('conductor loop no-progress guard: a repeated action with no effect is bounded and named', () => {
  it('the same extend-tokens decided without effect stops after the cap with ONE timeline line, sleeps, and an outside event gives at most the cap more', async () => {
    const s = await legacyMaskStand(50);
    const { stepId, answerSeq } = await overLimitAndAnswer(s);
    await s.until(() => signalsOf(s).length > 0, 4_000);

    const before = decisionsOf(s, 'extend-tokens', answerSeq).length;
    expect(before).toBeGreaterThan(0);
    expect(before).toBeLessThanOrEqual(LOOP_REPEAT_CAP);
    expect(signalsOf(s)).toHaveLength(1);
    const signal = signalsOf(s)[0]!.data as { severity: string; subject: string; detail: string };
    expect(signal.severity).toBe('warn');
    expect(signal.subject).toBe(s.taskId);
    expect(signal.detail).toContain('extend-tokens');

    // Спит, а не крутит: за паузу ни одного нового решения.
    await pause(150);
    expect(decisionsOf(s, 'extend-tokens', answerSeq)).toHaveLength(before);

    // Настоящее событие будит цикл: ещё не больше предела повторов, строка по-прежнему одна.
    s.port.usage(stepId, { input: 1, output: 1 });
    await pause(300);
    const after = decisionsOf(s, 'extend-tokens', answerSeq).length;
    expect(after - before).toBeLessThanOrEqual(LOOP_REPEAT_CAP);
    expect(signalsOf(s)).toHaveLength(1);
    await s.stop();
  });
});
