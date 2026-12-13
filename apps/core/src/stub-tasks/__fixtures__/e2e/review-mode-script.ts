import type { StepFn } from '@agentdeck/stub-model';
import {
  parseReviewTag,
  reviewLanesSequence,
  reviewLanesStep,
} from '@agentdeck/stub-model/scenarios/review-lanes';
import type { StubTask } from '../stub-tasks.types.ts';
import { scriptFor } from '../script.ts';

/**
 * Сценарий заглушки для шага ревью с режимом моделей (S7): сеанс ревью читает метку режима в брифе
 * и зовёт субагентов режима по одному за ход (`reviewLanesStep` пакета заглушки), дальше — ходы
 * задачи, как `scriptFor`. Каждый вызов Agent — ответ главного цикла, поэтому ходы задачи сдвинуты
 * на число субагентов режима; запрос субагента получает `DONE`.
 */

export function reviewModeScriptFor(task: Pick<StubTask, 'moves'>, closing = 'done'): StepFn {
  return (ctx) => {
    const lanes = reviewLanesStep(ctx);
    if (lanes !== null) return lanes;
    const tag = parseReviewTag(ctx.request.raw);
    const shift = tag ? reviewLanesSequence(tag).length : 0;
    const filler = Array.from({ length: shift }, () => ({ op: 'text' as const, text: closing }));
    return scriptFor({ moves: [...filler, ...task.moves] }, closing)(ctx);
  };
}
