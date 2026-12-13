import { describe, expect, it, vi } from 'vitest';
import { attempts, openAsk, stand } from './__fixtures__/run-harness.ts';
import { UNDELIVERED_TEXT_MAX } from './run.ts';

/**
 * F-08 (разбор 22.11): хвост вопроса точки 6 («открытые требования») читает журнал уже ПОСЛЕ того,
 * как шаг снят деревом и переведён в `round-cap`. Сбой чтения (EBUSY/EPERM от антивируса) бросал из
 * `perform` — вопрос не задавался, шаг оставался в `round-cap` без вопроса, и задача висела.
 * Теперь вопрос уходит без хвоста, а сбой попадает в заметку `raise.tail-failed`.
 * Настоящие: цикл исполнителя, `decideNext`, журнал и его свёртка, вопрос человеку; подделана сессия
 * модели, а чтение журнала один раз бросает — именно из хвоста вопроса (по стеку вызова).
 */

const FEATURE = { id: 'feature', version: 1 };

const state = vi.hoisted(() => ({ thrown: 0, armed: false }));

vi.mock('../../journal/read-lines.ts', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../journal/read-lines.ts')>();
  return {
    ...real,
    readJournalLines: (...args: Parameters<typeof real.readJournalLines>) => {
      if (state.armed && state.thrown === 0 && new Error('probe').stack?.includes('openOfStep')) {
        state.thrown++;
        throw new Error(`journal unreadable: EBUSY ${'b'.repeat(400)}`);
      }
      return real.readJournalLines(...args);
    },
  };
});

describe('F-08: a failed read of the journal for the question tail does not lose the round-cap question', () => {
  it('F-08 tail read throws once: the round-cap question is still asked (open, without the tail), the failure is noted, the loop does not fail', async () => {
    state.thrown = 0;
    state.armed = true;
    const notes: { event: string; data: Record<string, unknown> }[] = [];
    const s = await stand(FEATURE, {
      model: { 'work:0': 'silent', 'work:1': 'silent' },
      upkeepEveryMs: 5,
      note: (event, data) => notes.push({ event, data }),
    });
    await s.run.idle();
    state.armed = false;
    expect(state.thrown).toBe(1);
    const askId = openAsk(s.task, 'round-cap:');
    expect(askId).toBeDefined();
    expect(s.task.state.steps[s.task.state.asks[askId!]!.stepId!]?.state).toBe('failed');
    expect(notes.map((n) => n.event)).toContain('raise.tail-failed');
    // Текст сбоя — сообщение без префикса `Error:`, под тем же пределом, что причины журнала (F-60 r3).
    expect(notes.find((n) => n.event === 'raise.tail-failed')?.data.error).toBe(
      `journal unreadable: EBUSY ${'b'.repeat(400)}`.slice(0, UNDELIVERED_TEXT_MAX),
    );
    expect(notes.map((n) => n.event)).not.toContain('perform.failed');
    expect(notes.map((n) => n.event)).not.toContain('loop.failed');
    expect(attempts(s.task).filter((a) => a.startsWith('work:'))).toEqual([
      'work:0:failed:derived',
      'work:1:failed:derived',
    ]);
    await s.stop();
  });

  it('F-08 near-miss: the same scenario with a readable journal — the question is asked and nothing is noted', async () => {
    state.thrown = 0;
    state.armed = false;
    const notes: string[] = [];
    const s = await stand(FEATURE, {
      model: { 'work:0': 'silent', 'work:1': 'silent' },
      upkeepEveryMs: 5,
      note: (event) => notes.push(event),
    });
    await s.run.idle();
    expect(state.thrown).toBe(0);
    expect(openAsk(s.task, 'round-cap:')).toBeDefined();
    expect(notes).not.toContain('raise.tail-failed');
    await s.stop();
  });
});
