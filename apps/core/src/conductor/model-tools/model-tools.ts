import {
  isBrowserToolName,
  parseModelCall,
  toolPlanFor,
  type AskHumanCall,
  type BlockerCall,
  type BrowserToolName,
  type ModelToolName,
  type ModelToolReply,
  MODEL_TOOL_NAMES,
} from '@agentdeck/contracts/core/model-tools';
import { readJournalLines } from '../../journal/read-lines.ts';
import type { LiveTask } from '../../journal/resume.ts';
import type { RaiseInput } from '../human/human.types.ts';
import { raiseHumanPoint } from '../human/raise.ts';
import type { ModelToolDeps, SessionBinding } from './model-tools.types.ts';
import { handOff, handOffsView, STEP_STOPPED } from './hand-off.ts';
import { stepDone } from './step-done.ts';
import { unitDiff } from './unit-diff.ts';
import { handleWalkTool } from './walk-tools.ts';

/**
 * Сервер `agentdeck` со стороны ядра (03 §Model tools): один вход на шесть инструментов. Набор
 * инструментов зависит от вида шага (P73) — вызов инструмента, которого у шага нет, отказан, даже
 * если мост MCP его показал. Публикации, настройки и гранта среди них нет (F23): модель ими не
 * распоряжается ни одним вызовом.
 */

export const TOOL_NOT_IN_PLAN = 'tool-not-in-plan';

/** Отказ «плохие поля» для инструментов, кроме `step_done` (у него свой счёт повторов, P72). */
function invalid(issues: NonNullable<Extract<ModelToolReply, { ok: false }>['issues']>) {
  return { ok: false as const, code: 'invalid', message: 'call failed its schema', issues };
}

/**
 * Ответ без подключённого верификатора (`deps.check` нет — ядро собрано без обвязки зоны C,
 * как в прогонах заглушек фазы 2): той же формы, но без вердикта и с причиной — модель не может
 * принять его за зелёный, а `step_done` не примет запись, которой нет (P08).
 */
export const CHECK_ABSENT = {
  verdict: 'no-verdict',
  reason: 'verifier-absent',
  recordId: null,
  excerpt: '',
} as const;

/**
 * Вопрос модели — тот же подъём, что у права и дирижёра (G15): решение, `human.asked`, шаг ждёт.
 * Здесь только форма ответа модели: вне списка — продолжай с рекомендацией (P20), в списке —
 * номер вопроса и что делать.
 */
function humanPoint(
  task: LiveTask,
  b: SessionBinding,
  input: Omit<RaiseInput, 'stepId' | 'sessionId' | 'point' | 'dedupe'>,
  deps: ModelToolDeps,
): ModelToolReply {
  const raised = raiseHumanPoint(
    task,
    { ...input, stepId: b.stepId, sessionId: b.sessionId, point: null, dedupe: null },
    { policy: deps.humanPolicy(task, b) },
  );
  switch (raised.kind) {
    case 'fork':
      // Вне списка: шаг идёт дальше с рекомендацией модели, развилка — в итоговый отчёт.
      return {
        ok: true,
        result: {
          humanPoint: false,
          blocking: false,
          proceedWith: raised.proceedWith,
          reason: raised.reason,
          decisionSeq: raised.decisionSeq,
        },
      };
    case 'refused':
    case 'duplicate':
      // Вопрос модели не несёт ни пункта, ни ключа: сюда не доходит; на случай — честный отказ.
      return {
        ok: false,
        code: 'raise-refused',
        message: `human point not raised: ${raised.kind}`,
      };
    case 'asked':
      return {
        ok: true,
        result: {
          humanPoint: true,
          point: raised.point,
          blocking: raised.blocking,
          askId: raised.askId,
          next: raised.blocking ? 'wait for the answer' : `continue with ${input.recommendation}`,
        },
      };
  }
}

function askHuman(task: LiveTask, b: SessionBinding, call: AskHumanCall, deps: ModelToolDeps) {
  return humanPoint(
    task,
    b,
    {
      source: 'ask_human',
      action: call.action ?? null,
      question: call.question,
      options: call.options,
      recommendation: call.recommendation,
      blocking: call.blocking,
    },
    deps,
  );
}

/**
 * Помеха шага: в журнал сигналом всегда. Доступ — пункт 4 (06), его держит человек; остальное
 * (окружение, внешнее, конфликт требований) — не вопрос человеку: шаг кончается `step_done` с
 * исходом `blocked`, а помеха уходит в отчёт. Канонический исход конфликта требований — заявленное
 * «не применимо» с причиной, которое судит ревью (03:77-78, 02:66-67), а не остановка круга.
 */
function blocker(task: LiveTask, b: SessionBinding, call: BlockerCall, deps: ModelToolDeps) {
  task.append({
    kind: 'signal',
    actor: `session:${b.sessionId}`,
    stepId: b.stepId,
    sessionId: b.sessionId,
    data: { signal: 'step-blocker', severity: 'warn', subject: call.kind, detail: call.detail },
  });
  const unblock = 'unblock and continue';
  const finish = 'finish the step as blocked';
  const naRoad =
    'claim the conflicting requirement n/a in step_done with this reason (a review confirms or refutes it), then finish the step';
  const conflict = call.kind === 'requirement-conflict';
  return humanPoint(
    task,
    b,
    {
      source: 'blocker',
      action: call.kind === 'access' ? { kind: 'access-grant', target: call.kind } : null,
      question: `${call.kind}: ${call.detail}`,
      options: conflict ? [naRoad, finish] : [unblock, finish],
      recommendation: conflict ? naRoad : finish,
      blocking: call.kind === 'access',
    },
    deps,
  );
}

export const STEP_NOT_RUNNING = 'step-not-running';

/**
 * Вопрос и помеха — только из идущего шага (ревью F-106): шаг, уже ждущий ответа (или кончившийся),
 * второй вопрос не принимает — иначе копились бы `human.asked` при застывшем шаге.
 */
function notRunning(task: LiveTask, b: SessionBinding): ModelToolReply | undefined {
  const step = task.state.steps[b.stepId];
  const state = step?.state;
  if (state === 'running') {
    // Шаг, остановленный сигналом, но ещё в `running`, вопроса не поднимает: так же, как `hand_off`
    // и `step_done` (F-165), иначе человек получил бы блокирующий вопрос от уже снятого шага.
    const stops = step?.stops ?? [];
    if (stops.length === 0) return undefined;
    return { ok: false, code: STEP_STOPPED, message: `step stopped: ${stops.join('; ')}` };
  }
  return { ok: false, code: STEP_NOT_RUNNING, message: `step is ${state ?? 'unknown'}` };
}

function coreState(task: LiveTask, b: SessionBinding): ModelToolReply {
  const s = task.state;
  const step = s.steps[b.stepId];
  const openAsks = Object.entries(s.asks)
    .filter(([, a]) => a.state === 'open')
    .map(([askId, a]) => ({ askId, point: a.point }));
  return {
    ok: true,
    result: {
      taskId: s.taskId,
      task: s.task,
      unit: { unitId: b.unitId, state: s.units[b.unitId]?.state ?? null },
      step: { stepId: b.stepId, kind: b.stepKind, state: step?.state ?? null },
      openAsks,
      // Передачи кусков этого шага (P228): исход дочернего шага модель читает здесь.
      handOffs: handOffsView(s, b.stepId, () => readJournalLines(task.dir, task.taskId).lines),
    },
  };
}

export function isModelToolName(name: string): name is ModelToolName {
  return (MODEL_TOOL_NAMES as readonly string[]).includes(name);
}

function notInPlan(b: SessionBinding, name: string): ModelToolReply | null {
  const plan = toolPlanFor(b.stepKind);
  if (plan && isModelToolName(name) && plan.modelTools.includes(name)) return null;
  return {
    ok: false,
    code: TOOL_NOT_IN_PLAN,
    message: `${name} is not a tool of step kind ${b.stepKind}`,
  };
}

/**
 * Ответ синхронный у вопросов человеку, препятствия и состояния. Обещание — у `step_done` всегда
 * (свежесть доказательства читается с диска, G22) и у живой проверки с подключённым `deps.check`
 * (прогон ждёт слот и раннер); маршрут дожидается обоих.
 */
export function handleModelTool(
  task: LiveTask,
  b: SessionBinding,
  name: 'step_done',
  input: unknown,
  deps: ModelToolDeps,
): Promise<ModelToolReply>;
export function handleModelTool(
  task: LiveTask,
  b: SessionBinding,
  // Инструменты браузера отвечают обещанием (страница), синхронного ответа у них нет.
  name: Exclude<ModelToolName, 'step_done' | 'unit_diff' | BrowserToolName>,
  input: unknown,
  deps: ModelToolDeps & { check?: undefined },
): ModelToolReply;
export function handleModelTool(
  task: LiveTask,
  b: SessionBinding,
  name: string,
  input: unknown,
  deps: ModelToolDeps,
): ModelToolReply | Promise<ModelToolReply>;
export function handleModelTool(
  task: LiveTask,
  b: SessionBinding,
  name: string,
  input: unknown,
  deps: ModelToolDeps,
): ModelToolReply | Promise<ModelToolReply> {
  const refused = notInPlan(b, name);
  if (name === 'step_done')
    return refused ? Promise.resolve(refused) : stepDone(task, b, input, deps);
  if (refused) return refused;
  // Инструменты браузера (только шаг `walk`, этап 12) — свой вход.
  if (isBrowserToolName(name)) return handleWalkTool(task, b, name, input, deps);
  // Мимо плана сюда доходит только имя инструмента модели, и `step_done` уже ушёл выше.
  switch (name as Exclude<ModelToolName, 'step_done' | BrowserToolName>) {
    case 'check': {
      const parsed = parseModelCall('check', input);
      if (!parsed.ok) return invalid(parsed.issues);
      if (!deps.check) return { ok: true, result: CHECK_ABSENT };
      return deps.check(task, b, parsed.value).then(
        (result): ModelToolReply => ({ ok: true, result }),
        (error: unknown): ModelToolReply => ({
          ok: false,
          code: 'check-failed',
          message: error instanceof Error ? error.message : String(error),
        }),
      );
    }
    case 'ask_human': {
      const parsed = parseModelCall('ask_human', input);
      if (!parsed.ok) return invalid(parsed.issues);
      return notRunning(task, b) ?? askHuman(task, b, parsed.value, deps);
    }
    case 'blocker': {
      const parsed = parseModelCall('blocker', input);
      if (!parsed.ok) return invalid(parsed.issues);
      return notRunning(task, b) ?? blocker(task, b, parsed.value, deps);
    }
    case 'core_state': {
      const parsed = parseModelCall('core_state', input);
      return parsed.ok ? coreState(task, b) : invalid(parsed.issues);
    }
    case 'hand_off':
      return handOff(task, b, input, deps);
    case 'unit_diff': {
      const parsed = parseModelCall('unit_diff', input);
      if (!parsed.ok) return invalid(parsed.issues);
      const facts = deps.unitDiff?.(task, b);
      if (!facts) return { ok: false, code: 'not-wired', message: 'unit_diff is not connected' };
      if (!('value' in facts))
        return {
          ok: false,
          code: 'unknown',
          message: `unit copy unreadable: ${'unknown' in facts ? facts.unknown : 'absent'}`,
        };
      return unitDiff(parsed.value, facts.value).then((reply): ModelToolReply =>
        reply.ok
          ? { ok: true, result: reply }
          : { ok: false, code: reply.code, message: reply.message },
      );
    }
  }
}
