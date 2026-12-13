import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { StepContext, StepFn, StepResult } from '@agentdeck/stub-model';
import type { TimedMove } from '../../stub-tasks.types.ts';
import {
  assistantTurns,
  briefValues,
  findBuiltin,
  moveAt,
  SIDE_REPLY,
  stepFor,
  TURN_END_TEXT,
} from '../../script.ts';
import type { ModelPlan, PlanStep } from './interventions.types.ts';

/**
 * Сценарий модели вмешательств — над общей заглушкой (`packages/stub-model`, P120), своего кода
 * протоколов нет. Шаг задачи узнаётся по метке брифа, его номер — порядок первого появления id
 * шага (файл `steps-seen.jsonl`: сервер заглушки переживает ядро, память процесса — нет).
 *
 * Ходы шага: запись файла, [вопрос человеку], `git add`, `git commit`, `step_done`, текст.
 * Ворота: перед ходом `gate.at` модель пишет `<root>/gates/<name>.waiting` и держит ответ, пока
 * тест не положит `.open` — так команда человека приходит ровно посреди шага.
 */

const GATE_CAP_MS = 300_000;

export function movesOf(step: PlanStep): TimedMove[] {
  const moves: TimedMove[] = [
    { op: 'write', path: `\${copy}/${step.file}`, content: step.content },
  ];
  if (step.ask) {
    moves.push({
      op: 'model-tool',
      tool: 'ask_human',
      args: {
        question: step.ask.question,
        options: ['yes', 'no'],
        recommendation: 'yes',
        blocking: step.ask.blocking,
        action: step.ask.blocking
          ? { kind: 'credential', target: 'proof-token' }
          : { kind: 'tracker-write', target: 'PROJ-1' },
      },
      // Блокирующий вопрос ставит шаг в ожидание: ход CLI кончается, ответ придёт новым ходом.
      ...(step.ask.blocking ? { turnEnd: true as const } : {}),
    });
  }
  moves.push(
    { op: 'shell', argv: ['git', 'add', step.file] },
    { op: 'shell', argv: ['git', 'commit', '-q', '-m', step.message] },
    {
      op: 'model-tool',
      tool: 'step_done',
      args: { stepId: '${stepId}', outcome: 'done', requirements: [], summary: step.message },
    },
    { op: 'text', text: 'Step finished.' },
  );
  return moves;
}

/** Номер шага по порядку первого появления; запись — до ответа, повтор запроса её не дублирует. */
export function stepIndex(root: string, stepId: string): number {
  const file = join(root, 'steps-seen.jsonl');
  const seen = existsSync(file)
    ? readFileSync(file, 'utf8')
        .split('\n')
        .filter((l) => l.trim() !== '')
    : [];
  const at = seen.indexOf(stepId);
  if (at >= 0) return at;
  appendFileSync(file, `${stepId}\n`);
  return seen.length;
}

async function waitGate(root: string, name: string): Promise<void> {
  const dir = join(root, 'gates');
  const open = join(dir, `${name}.open`);
  if (existsSync(open)) return;
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${name}.waiting`), `${Date.now()}\n`);
  const until = Date.now() + GATE_CAP_MS;
  while (!existsSync(open) && Date.now() < until) {
    await new Promise((r) => setTimeout(r, 100));
  }
}

export function interventionScript(plan: ModelPlan): StepFn {
  return async (ctx: StepContext): Promise<StepResult> => {
    // Боковые запросы CLI (заголовок, память) оболочки не объявляют — ход не тратится.
    if (!findBuiltin(ctx.info.tools, 'shell')) return { text: SIDE_REPLY };
    const values = briefValues(ctx.request.body);
    if (!values.stepId) return { text: SIDE_REPLY };
    const index = stepIndex(plan.root, values.stepId);
    const step = plan.steps[index];
    if (!step) return { text: `no plan for step #${index}` };
    const moves = movesOf(step);
    const move = moveAt(moves, assistantTurns(ctx.dialect, ctx.request.body));
    if (!move) return { text: 'done' };
    if (move === 'turn-end') return { text: TURN_END_TEXT };
    if (step.gate && moves.indexOf(move) === step.gate.at)
      await waitGate(plan.root, step.gate.name);
    return stepFor(move, ctx);
  };
}
