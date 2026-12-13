import { describe, expect, it } from 'vitest';
import type { JournalLine } from '@agentdeck/contracts/core/journal';
import { scenarioHooks } from '../../bootstrap/conductor-wiring/scenario.ts';
import type { ScenarioWiringDeps } from '../../bootstrap/conductor-wiring/scenario.ts';
import { readJournalLines } from '../../journal/read-lines.ts';
import { presetOf } from '../scenario/presets.ts';
import { attempts, stand } from './__fixtures__/run-harness.ts';
import { previousRedOf, STEP_RED_SIGNAL } from './red-reason.ts';
import type { StepCtx } from './run.types.ts';

/**
 * Причина красной проверки шага (настоящие прогоны этапа 13, be-m-01b): вердикт крючка со
 * `stop: 'step'` терялся — «Проверка интеграции» краснела дважды, журнал не говорил почему, а
 * следующий круг модели не знал, что чинить. Теперь исполнитель пишет сигнал `step-red` перед
 * переходом `checked-red`, а бриф следующего круга того же шага несёт причину.
 */

const FEATURE = { id: 'feature', version: 1 };

describe('a red check keeps its reason (stage 13 real runs)', () => {
  it('the red verdict is journaled as a step-red signal before checked-red, and the next round of the step is briefed with it', async () => {
    const s = await stand(FEATURE, { post: { 'work:0': 'red' } });
    await s.run.idle();
    // Красный круг кончается заменой (`reenter-step`: провал «superseded»), следующий круг идёт.
    expect(attempts(s.task).filter((a) => a.startsWith('work:'))).toEqual([
      'work:0:failed:core',
      'work:1:done:claimed',
    ]);
    const lines = readJournalLines(s.dir, s.taskId).lines;
    const work0 = Object.entries(s.task.state.steps).find(
      ([, r]) => r.stepDefId === 'work' && r.round === 0,
    )!;
    const signal = lines.findIndex(
      (l) =>
        l.kind === 'signal' && (l.data as JournalLine<'signal'>['data']).signal === STEP_RED_SIGNAL,
    );
    const red = lines.findIndex(
      (l) =>
        l.kind === 'step.transition' &&
        (l.data as { event: string }).event === 'checked-red' &&
        l.stepId === work0[0],
    );
    expect(signal).toBeGreaterThanOrEqual(0);
    expect(signal).toBeLessThan(red);
    expect(lines[signal]).toMatchObject({
      stepId: work0[0],
      unitId: work0[1].unitId,
      data: { severity: 'warn', subject: 'check-red', detail: 'r' },
    });

    const work1 = Object.entries(s.task.state.steps).find(
      ([, r]) => r.stepDefId === 'work' && r.round === 1,
    )!;
    const at = { unitId: work1[1].unitId, stepDefId: 'work' };
    expect(previousRedOf(lines, s.task.state, { ...at, round: 1 })).toBe('check-red: r');
    expect(previousRedOf(lines, s.task.state, { ...at, round: 0 })).toBeNull();
    expect(previousRedOf(lines, s.task.state, { ...at, stepDefId: 'review', round: 1 })).toBeNull();

    // Настоящий крючок сценария над журналом прогона: часть шага круга 1 называет причину.
    const deps = {
      registry: { view: () => s.task.state, live: () => s.task },
    } as unknown as ScenarioWiringDeps;
    const ctx: StepCtx = {
      taskId: s.taskId,
      unitId: work1[1].unitId,
      repoKey: 'r1',
      copyDir: null,
      stepId: work1[0],
      def: presetOf(FEATURE)!.steps.find((d) => d.id === 'work')!,
      round: 1,
      sessionId: null,
    };
    const brief = await scenarioHooks(deps).preStep!(ctx);
    const step = brief.sections.find((x) => x.id === 'step')!.text;
    expect(step).toContain('The previous round of this step was red: check-red: r');
    const first = await scenarioHooks(deps).preStep!({ ...ctx, stepId: work0[0], round: 0 });
    expect(first.sections.find((x) => x.id === 'step')!.text).not.toContain('previous round');
    await s.stop();
  });
});
