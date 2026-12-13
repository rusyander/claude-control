import type { StepDoneCall } from '@agentdeck/contracts/core/model-tools';
import type {
  BriefSection,
  ConductorHooks,
  CoreWrite,
  CoreWriteIntent,
  HookVerdict,
  Outgoing,
  PublishOutcome,
  StepCtx,
  UnitCtx,
} from './hooks.types.ts';

/**
 * Опрос крючков зон (CD§9) в постоянном порядке сборки: вердикты складываются по «и» — первый
 * отказ решает, разделы брифа и факты собираются от всех. Нет крючков — «да»: зона, которой ещё
 * нет, в этой точке ничего не решает (её отсутствие названо в отчёте зоны B, а не скрыто здесь).
 */

const OK: HookVerdict = { ok: true };

function and(a: HookVerdict, b: HookVerdict): HookVerdict {
  return a.ok ? b : a;
}

export async function unitStart(
  hooks: readonly ConductorHooks[],
  u: UnitCtx,
): Promise<{ verdict: HookVerdict; sections: BriefSection[] }> {
  let verdict = OK;
  const sections: BriefSection[] = [];
  for (const h of hooks) {
    if (!h.onUnitStart) continue;
    const got = await h.onUnitStart(u);
    verdict = and(verdict, got.verdict);
    sections.push(...got.sections);
  }
  return { verdict, sections };
}

export async function preStep(
  hooks: readonly ConductorHooks[],
  s: StepCtx,
): Promise<{ verdict: HookVerdict; sections: BriefSection[] }> {
  let verdict = OK;
  const sections: BriefSection[] = [];
  for (const h of hooks) {
    if (!h.preStep) continue;
    const got = await h.preStep(s);
    verdict = and(verdict, got.verdict);
    sections.push(...got.sections);
  }
  return { verdict, sections };
}

export async function postStep(
  hooks: readonly ConductorHooks[],
  s: StepCtx,
  claim: StepDoneCall | null,
): Promise<{ verdict: HookVerdict; facts: Record<string, unknown> }> {
  let verdict = OK;
  const facts: Record<string, unknown> = {};
  for (const h of hooks) {
    if (!h.postStep) continue;
    const got = await h.postStep(s, claim);
    verdict = and(verdict, got.verdict);
    Object.assign(facts, got.facts);
    // Первый отказ решает: шагу, которому уже отказано, поздние зоны (настоящие проверки L3,
    // очередь до 30 минут) не нужны — копию откатят (F-199).
    if (!verdict.ok) break;
  }
  return { verdict, facts };
}

export async function finalGate(
  hooks: readonly ConductorHooks[],
  u: UnitCtx,
): Promise<{ verdict: HookVerdict; compositionId: string | null }> {
  let verdict = OK;
  let compositionId: string | null = null;
  for (const h of hooks) {
    if (!h.onFinalGate) continue;
    const got = await h.onFinalGate(u, { verdict, compositionId });
    verdict = and(verdict, got.verdict);
    compositionId ??= got.compositionId;
  }
  return { verdict, compositionId };
}

/**
 * Шаг публикации: первый крючок, давший ответ, решает (публикатор один). Нет ни одного — шаг не
 * может сдаться «да»: публикации не было (`publisher-unwired`), а не молчаливый пропуск.
 */
export async function publish(
  hooks: readonly ConductorHooks[],
  s: StepCtx,
  compositionId: string | null,
): Promise<PublishOutcome | null> {
  for (const h of hooks) {
    if (!h.onPublish) continue;
    const got = await h.onPublish(s, compositionId);
    if (got) return got;
  }
  return null;
}

/**
 * Скобка своей записи ядра в копию (`CoreWrite`): края — каждый крючок по порядку, конец — и после
 * сбоя записи (наполовину сделанная запись — тоже своя) и после сбоя края: открытая скобка не
 * остаётся висеть. Нет крючков — просто запись.
 */
export async function coreWrite<T>(
  hooks: readonly ConductorHooks[],
  u: UnitCtx,
  write: () => Promise<T>,
  intent?: CoreWriteIntent,
): Promise<T> {
  try {
    for (const h of hooks) if (h.beforeCoreWrite) await h.beforeCoreWrite(u, intent);
    return await write();
  } finally {
    for (const h of hooks) if (h.afterCoreWrite) await h.afterCoreWrite(u, intent);
  }
}

/** Контекст шага ядра со скобкой своей записи: крючки, пишущие в копию, пишут через `ownWrite`. */
export function withOwnWrite<C extends UnitCtx>(
  hooks: readonly ConductorHooks[],
  c: C,
): C & { ownWrite: CoreWrite } {
  const plain = { ...c };
  return { ...c, ownWrite: (write, intent) => coreWrite(hooks, plain, write, intent) };
}

export async function turnEnd(
  hooks: readonly ConductorHooks[],
  s: StepCtx,
  turn: { seq: number; hadStepDone: boolean },
): Promise<Outgoing[]> {
  const out: Outgoing[] = [];
  for (const h of hooks) if (h.onTurnEnd) out.push(...(await h.onTurnEnd(s, turn)).send);
  return out;
}

/**
 * Задача стоит на ожидании оценки «точка деления пройдена, деления нет» (`ESTIMATE_SPLIT_WAIT`, D6):
 * каждый крючок пересчитывает, пора ли деление, и пишет его (`onEstimateWait`); крючки — по порядку.
 */
export async function estimateWait(
  hooks: readonly ConductorHooks[],
  taskId: string,
): Promise<void> {
  for (const h of hooks) if (h.onEstimateWait) await h.onEstimateWait(taskId);
}

export async function beforeDeliver(
  hooks: readonly ConductorHooks[],
  s: StepCtx,
): Promise<BriefSection[]> {
  const out: BriefSection[] = [];
  for (const h of hooks) if (h.beforeDeliver) out.push(...(await h.beforeDeliver(s)).sections);
  return out;
}

export async function unitEnd(hooks: readonly ConductorHooks[], u: UnitCtx): Promise<void> {
  for (const h of hooks) if (h.onUnitEnd) await h.onUnitEnd(u);
}

export async function taskEnd(
  hooks: readonly ConductorHooks[],
  taskId: string,
  at: 'ended',
): Promise<void> {
  for (const h of hooks) if (h.onTaskEnd) await h.onTaskEnd(taskId, at);
}
