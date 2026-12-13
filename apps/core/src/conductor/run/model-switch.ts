import type { LiveTask } from '../../journal/resume.ts';
import type { TaskFoldState } from '../../journal/reduce/reduce.types.ts';
import { MODEL_SWITCH_SIGNAL } from '../../journal/reduce/stage4.ts';
import { decideRouting, type RoutingEnv } from '../scenario/index.ts';
import { undeliveredText } from './moves.ts';
import type { LiveSession, SessionModelSwitch, SessionPort, StepCtx } from './run.types.ts';

/**
 * Строка смены модели живой сессии (фаза N): subject — сессия, detail — JSON
 * `{overrideSeq, requested, model, ok, reason}`; `info` — CLI сменил модель, `warn` — нет. Удачную
 * свёртка кладёт в `sessions[id].modelServed` (`journal/reduce/stage4.ts`).
 */
export { MODEL_SWITCH_SIGNAL };

type OverrideRow = TaskFoldState['overrides'][number];

/**
 * Последняя правка модели шага (на задачу, его единицу или сам шаг) новее `after`; нет — `undefined`.
 * Какая модель в итоге, решает суд `tier` (`decideRouting`): строка — только повод спросить его снова.
 */
export function newerModelRow(
  state: TaskFoldState,
  step: { stepId: string; unitId: string },
  after: number,
): OverrideRow | undefined {
  const ids = new Set([state.taskId, step.unitId, step.stepId]);
  return state.overrides
    .filter((o) => o.field === 'model' && o.seq > after && ids.has(o.scopeId))
    .at(-1);
}

/** Исход до CLI: смена не нужна или невозможна без нового сеанса — причина английской прозой. */
type Precheck = { send: string } | { done: SessionModelSwitch; model: string | null };

function precheck(
  task: LiveTask,
  s: StepCtx,
  entry: LiveSession,
  env: RoutingEnv | undefined,
): Precheck {
  const session = task.state.sessions[entry.sessionId];
  const current = entry.model ?? session?.modelAsked ?? null;
  const refuse = (reason: string): Precheck => ({ done: { ok: false, reason }, model: current });
  if (!session) return refuse('session is not journaled');
  const tier = decideRouting(
    task.state,
    { stepId: s.stepId, unitId: s.unitId, def: s.def },
    env,
  ).tier;
  if (!tier.ok) return refuse(`no route for the step now: ${tier.reasons.join('; ')}`);
  if (tier.adapter !== session.adapter || tier.route.id !== session.route.id)
    return refuse(
      `the model moves the step to ${tier.adapter} on route ${tier.route.id}: a running session cannot change its CLI or route`,
    );
  // Маршрут с адресом держит модель арендой (свой сервер, шлюз, ключ вендора): другая модель — другая
  // аренда, то есть новый сеанс. На ходу меняется только модель входа самого CLI.
  if (session.route.kind !== 'cli-login')
    return refuse(`route ${session.route.id} holds its model by lease: the next session takes it`);
  if (tier.model === null) return refuse('the step names no model: the CLI default stays');
  if (tier.model === current) return { done: { ok: true, model: tier.model }, model: current };
  return { send: tier.model };
}

/**
 * Модель живой сессии чата — по правке, записанной после её запуска: в конце хода сессии ядро
 * спрашивает суд `tier` заново и, если меняется только модель входа CLI, шлёт её CLI (`setModel`) —
 * следующий ход идёт ею в том же процессе. Отказ CLI, его молчание или маршрут, который на ходу не
 * меняется, оставляют модель прежней: её возьмёт следующий сеанс. Исход — строка `model-switch`.
 */
export async function switchLiveModel(
  task: LiveTask,
  s: StepCtx,
  entry: LiveSession,
  row: OverrideRow,
  sessions: SessionPort,
  env?: RoutingEnv,
): Promise<void> {
  entry.switchedSeq = row.seq;
  const pre = precheck(task, s, entry, env);
  let outcome: SessionModelSwitch;
  let requested: string | null;
  if ('done' in pre) {
    outcome = pre.done;
    requested = pre.done.ok ? pre.done.model : null;
  } else if (!sessions.setModel) {
    requested = pre.send;
    outcome = { ok: false, reason: 'the session port cannot switch a running model' };
  } else {
    requested = pre.send;
    const requestId = `set-model:${entry.sessionId}:${row.seq}`;
    outcome = await sessions
      .setModel(entry.sessionId, pre.send, requestId)
      .catch((err: unknown) => ({ ok: false as const, reason: undeliveredText(err) }));
  }
  if (outcome.ok) entry.model = outcome.model;
  const model = outcome.ok
    ? outcome.model
    : (entry.model ?? task.state.sessions[entry.sessionId]?.modelAsked ?? null);
  task.append({
    kind: 'signal',
    actor: 'core',
    sessionId: entry.sessionId,
    data: {
      signal: MODEL_SWITCH_SIGNAL,
      severity: outcome.ok ? 'info' : 'warn',
      subject: entry.sessionId,
      detail: JSON.stringify({
        overrideSeq: row.seq,
        requested,
        model,
        ok: outcome.ok,
        reason: outcome.ok ? null : outcome.reason,
      }),
    },
  });
}
