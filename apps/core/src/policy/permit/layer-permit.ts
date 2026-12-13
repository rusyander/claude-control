import { toolPlanFor } from '@agentdeck/contracts/core/model-tools';
import type { PermissionAsk, SubagentModelEnv } from '../../adapters/adapter.types.ts';
import { deny, type Refusal } from './judge-helpers.ts';
import type { PermitContext } from './permit.types.ts';

/**
 * Навык и подагент человека в сессии ядра (06:115, 06:124, G5): судятся только по фактам слоя
 * сеанса. Нет фактов — отказ с именем, как прежде у `other`: класс, которого ядро не доказало,
 * не разрешается молча.
 */

/**
 * Итог ветки слоя: сигнала владения не несёт (его ставит только правка). Решение класса `permit`
 * отдаёт один `decidePermit` (P01) — ветка лишь свой итог, как `ReadVerdict` у чтения.
 */
export type LayerVerdict = Refusal | { allow: true; signal: null; reason: string };

/** Навык — только инструкции модели: разрешён, когда навыки сеанса включены, и на шаге чтения. */
export function skillVerdict(ask: PermissionAsk, ctx: PermitContext): LayerVerdict {
  if (ctx.layer?.skills === 'on')
    return { allow: true, signal: null, reason: `skill ${ask.target}: user skills are on` };
  const why = ctx.layer ? 'user skills are off for this session' : 'no user layer facts';
  return deny('skills-off', `skill ${ask.target}: ${why}`, null);
}

/** Модель, которой пойдёт подагент, и её источник; `session` — модель сеанса (не выше потолка). */
type ModelPick = { model: string; source: string } | { session: string };

/**
 * Модель подагента в порядке CLI (Claude Code 2.1.322, `jq`/`IJe`, D1): `_FORCE` — модель окружения
 * поверх вызова и определения (модель вызова под `_FORCE` не судится вовсе, и `inherit` тоже: схема
 * инструмента её снимает — отказ надёжнее догадки); иначе вызов (`inherit` — модель сеанса) >
 * определение (`inherit` — модель сеанса, окружение не действует) > окружение > модель сеанса.
 */
function pickModel(
  ask: PermissionAsk,
  sub: NonNullable<PermitContext['subagents']>,
  env: SubagentModelEnv | undefined,
): ModelPick {
  if (env?.force) {
    const by = env.forceSource ?? 'forced env';
    return env.model
      ? { model: env.model, source: `${by}: env ${env.source}` }
      : { session: `${by}, no env model (${env.source}): the session model` };
  }
  const requested = ask.model || null;
  if (requested === 'inherit') return { session: 'requested inherit: the session model' };
  if (requested !== null) return { model: requested, source: 'requested' };
  const defined = sub.definitionModel?.(ask.target) || null;
  if (defined === 'inherit')
    return { session: `definition ${ask.target} says inherit: the session model` };
  if (defined !== null) return { model: defined, source: `definition ${ask.target}` };
  if (env?.model) return { model: env.model, source: `env ${env.source}` };
  return { session: 'inherits the session model' };
}

/**
 * Подагент: пущен пробой (`caps.subagentHooks`), на шаге чтения — только если запреты держатся
 * внутри него; модель, которой он пойдёт (`pickModel`: вызов, определение, окружение сеанса), не
 * выше потолка, ранг неизвестен — отказ. Потолок не назван — модель, названная CLI этому сеансу; не
 * известен и так — чат пускает модель с рангом. Сеанс единицы под ведением (этап 11, P141)
 * подагента не зовёт вовсе: суд по типизированному действию `subagent`, а не по имени инструмента.
 */
export function subagentVerdict(
  ask: PermissionAsk,
  ctx: PermitContext,
  stepKind?: string,
): LayerVerdict {
  const sub = ctx.subagents;
  if (sub?.leadWorker)
    return deny(
      'lead-worker',
      `subagent ${ask.target}: a lead-routed unit session works alone — the lead splits the work`,
      null,
    );
  if (!sub?.allowed) {
    const why = sub ? 'the probe has not proven core hooks hold inside subagents' : 'no facts';
    return deny('subagent-unproven', `subagent ${ask.target}: ${why}`, null);
  }
  if (stepKind !== undefined && (toolPlanFor(stepKind)?.builtins ?? 'read-only') === 'read-only') {
    if (!sub.readOnlyHolds)
      return deny(
        'read-only-step',
        `step kind ${stepKind} is read-only: subagent ${ask.target} could edit`,
        null,
      );
  }
  const env = sub.subagentEnv?.();
  if (env === null)
    return deny(
      'subagent-model-unknown',
      `subagent ${ask.target}: the session's subagent model environment could not be read`,
      null,
    );
  const picked = pickModel(ask, sub, env);
  if ('session' in picked)
    return { allow: true, signal: null, reason: `subagent ${ask.target}: ${picked.session}` };
  const { model, source } = picked;
  // Маршрут знает одну модель (F-36): ступень, направленная привязкой, — та же модель сеанса;
  // прочее имя сервер не найдёт, и ранг против потолка тут ничего не доказывает.
  if (sub.servedAsSession) {
    if (sub.servedAsSession(model))
      return {
        allow: true,
        signal: null,
        reason: `subagent ${ask.target}: ${source} model ${model} — the route maps it to the session model`,
      };
    return deny(
      'subagent-model-unknown',
      `subagent ${ask.target}: ${source} model ${model} is unknown to the route — it serves only the session model`,
      null,
    );
  }
  const rank = sub.modelRank(model);
  if (rank === null)
    return deny(
      'subagent-model-unknown',
      `subagent ${ask.target}: ${source} model ${model} has no known rank`,
      null,
    );
  const ceiling = ceilingOf(sub);
  if (ceiling.rank === null) {
    if (sub.openWithoutCeiling)
      return {
        allow: true,
        signal: null,
        reason: `subagent ${ask.target}: ${source} model ${model}, no ceiling is known for this chat (${ceiling.why})`,
      };
    return deny(
      'subagent-model-unknown',
      `subagent ${ask.target}: ${source} model ${model}, but the ceiling rank is unknown`,
      null,
    );
  }
  if (rank > ceiling.rank)
    return deny(
      'model-above-ceiling',
      `subagent ${ask.target}: ${source} model ${model} is above the ${ceiling.label ?? 'task ceiling'}`,
      null,
    );
  return {
    allow: true,
    signal: null,
    reason: `subagent ${ask.target}: ${source} model ${model} within the ${ceiling.label ?? 'ceiling'}`,
  };
}

/** `label` — потолок, названный CLI; нет — названный потолок (тексты причин как прежде). */
type Ceiling = { rank: number; label?: string } | { rank: null; why: string };

/**
 * Потолок на момент суда (03:147): названный (задача / модель сеанса), иначе модель, которую CLI
 * сам назвал этому сеансу. Догадки нет: не назван никем — ранга нет.
 */
function ceilingOf(sub: NonNullable<PermitContext['subagents']>): Ceiling {
  if (sub.ceilingRank !== null) return { rank: sub.ceilingRank };
  if (!sub.reportedCeiling) return { rank: null, why: 'the named ceiling has no known rank' };
  const reported = sub.reportedCeiling();
  if (reported === null)
    return { rank: null, why: 'the session runs the CLI default model, none reported yet' };
  if (reported.rank === null)
    return { rank: null, why: `the CLI reported model ${reported.model}, which has no known rank` };
  return { rank: reported.rank, label: `session ceiling ${reported.model} (reported by the CLI)` };
}
