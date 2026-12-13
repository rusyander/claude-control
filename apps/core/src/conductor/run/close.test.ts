import { describe, expect, it } from 'vitest';
import type { LiveTask } from '../../journal/resume.ts';
import { closeTask } from './close.ts';
import { UNDELIVERED_TEXT_MAX } from './moves.ts';

/**
 * Сбой при закрытии задачи (снятие сессий или крючок конца) пишется заметкой `task-end.failed` —
 * текст её, как у остальных заметок ядра, без префикса `Error:` и не длиннее предела (F-58): сырой
 * `String(err)` уносил в журнал весь текст сбоя хоста.
 * Настоящий `closeTask`; задача и заметка — записи в массиве, крючков конца нет.
 *
 * @covers conductor/run/close.ts
 */

const task = { taskId: 't1', state: { ended: 'done' } } as unknown as LiveTask;

async function noteOf(
  failure: unknown,
): Promise<{ event: string; data: Record<string, unknown> }[]> {
  const notes: { event: string; data: Record<string, unknown> }[] = [];
  await closeTask(task, {
    hooks: [],
    stopSessions: () => Promise.reject(failure),
    note: (event, data) => notes.push({ event, data }),
  });
  return notes;
}

describe('closeTask', () => {
  it('a failed session stop is noted as task-end.failed with the bare message, no Error: prefix', async () => {
    expect(await noteOf(new Error('хост недоступен'))).toEqual([
      { event: 'task-end.failed', data: { ended: 'done', error: 'хост недоступен' } },
    ]);
  });

  it('the note text is cut to the shared limit', async () => {
    const [note] = await noteOf(new Error('x'.repeat(UNDELIVERED_TEXT_MAX * 3)));
    expect(note?.data.error).toBe('x'.repeat(UNDELIVERED_TEXT_MAX));
  });

  it('a thrown non-Error is noted as its string', async () => {
    expect((await noteOf('просто строка'))[0]?.data.error).toBe('просто строка');
  });

  it('a clean close writes no note', async () => {
    const notes: unknown[] = [];
    await closeTask(task, {
      hooks: [],
      stopSessions: () => Promise.resolve(),
      note: (event) => notes.push(event),
    });
    expect(notes).toEqual([]);
  });
});
