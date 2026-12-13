import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { SplitEnv } from '../../conductor/estimate/index.ts';
import type { LiveTask } from '../../journal/resume.ts';
import { tempDir } from '../../journal/__fixtures__/journal-harness.ts';
import { splitPrecheckPort } from './split.ts';

/**
 * F-230: сценарий, ставший нечитаемым посреди задачи, не теряет сухую предпроверку молча — как исключение
 * (F-207), пропуск назван в журнале ядра (`split-precheck-skipped`), конец шага судит прежним путём.
 */

describe('F-230: a skipped dry split precheck is named', () => {
  it('an unresolvable scenario notes split-precheck-skipped and gives null', async () => {
    const notes: { event: string; data: Record<string, unknown> }[] = [];
    const port = splitPrecheckPort(
      () =>
        ({ libraryDir: join(tempDir('precheck-skipped-'), 'scenarios') }) as unknown as SplitEnv,
      (event, data) => void notes.push({ event, data }),
    );
    const task = {
      taskId: 't1',
      state: {
        task: 'estimating',
        steps: { s1: { stepDefId: 'plan' } },
        created: { scenario: { id: 'no-such-scenario', version: 1 }, repos: [] },
      },
    } as unknown as LiveTask;
    const got = await port(task, { stepId: 's1' } as never, {} as never);
    expect(got).toBeNull();
    expect(notes).toEqual([
      { event: 'split-precheck-skipped', data: { reason: 'scenario unresolved' } },
    ]);
  });
});
