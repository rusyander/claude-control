import {
  ADDED_REQUIREMENT_REF,
  type PlanPieceExt,
  type StepDoneCall,
} from '@agentdeck/contracts/core/model-tools';
import type { JournalLine } from '@agentdeck/contracts/core/journal';
import type { StepDef } from '@agentdeck/contracts/core/scenario';
import type { LiveTask } from '../../journal/resume.ts';
import type { SplitEnv } from '../estimate/estimate.types.ts';
import { isFusionDefId } from '../fusion/derive.ts';
import { extractionPlan, requirementsInputOf } from '../requirements/index.ts';
import {
  decideSplit,
  type SplitCheckDecision,
  type SplitDeliverable,
} from '../split-check/index.ts';
import { linesOf, reviewTargetsOf } from './journal-view.ts';
import { splitInputOf } from './precheck.ts';
import { afterAccept, proposedOfClaim, proposeSplit, repoKeyFor } from './split.ts';
import type {
  AfterAccept,
  ProposalSource,
  ProposedUnit,
  SplitFlowInput,
  SplitOutcome,
} from './split.types.ts';

/**
 * Где оценка кончается и предлагается деление (G6): после шага плана или деления; в сценарии без
 * них (только ревью) — после разбора. Шаг вне оценки (задача уже не `estimating`) не делит.
 */
export function isSplitPoint(steps: readonly StepDef[], def: StepDef): boolean {
  // План-кандидат слияния (P229a) не делит: на деление уходят только куски судьи.
  if (isFusionDefId(def.id)) return false;
  if (def.kind === 'plan' || def.kind === 'split') return true;
  return def.kind === 'intake' && !steps.some((s) => s.kind === 'plan' || s.kind === 'split');
}

/** Что сдаёт задача: сценарий «только ревью» — ревью, число MR — у разбора (02:19, 02:69). */
export function deliverableOf(scenarioId: string, mrCount: number | null): SplitDeliverable {
  return scenarioId === 'review-only' ? { kind: 'review', mrCount } : { kind: 'change' };
}

/** Соло: одна единица — единица 0 как есть (её имя, репозиторий, свои пути). */
function soloOf(task: LiveTask): ProposedUnit[] {
  const zero = Object.values(task.state.units).find((u) => u.splitId === null);
  return [
    {
      name: zero?.name ?? 'estimate',
      repoKey: zero?.repoKey ?? task.state.created?.repos[0]?.repoKey ?? '(not named)',
      ownedPaths: zero?.ownedPaths ?? ['**'],
      deps: [],
      contract: false,
      estimate: { minutes: null, tokens: null },
    },
  ];
}

export interface SplitPointResult {
  outcome: SplitOutcome;
  after: AfterAccept | null;
}

/** Предложение точки деления до суда: единицы, автор и вход суда. */
interface SplitPointProposal {
  units: ProposedUnit[];
  by: ProposalSource['by'];
  input: SplitFlowInput;
}

/**
 * Требования, которые заявление ещё только запишет (`applyExtraction` после `step.claimed`):
 * id-заглушки извлечённых и добавленных сверкой. Предпроверка в `step_done` судит план так, как
 * его судит конец шага, где эти строки уже есть: ссылка `added:<n>` встаёт на свою заглушку,
 * новое требование открыто. Шаг уже извлёк (повтор после краха) — заглушек нет, строки журнала.
 */
interface PendingRequirements {
  added: readonly string[];
  open: readonly string[];
}

const QUOTE_POINTS = 80;

/** Начало требования для текста отказа: в одну строку, по кодовым точкам — пара не рвётся (F-299, F-300). */
export function quoteOf(text: string): string {
  const flat = text.replaceAll('\r', ' ').replaceAll('\n', ' ');
  const points = Array.from(flat);
  return points.length <= QUOTE_POINTS ? flat : points.slice(0, QUOTE_POINTS).join('');
}

function pendingOf(task: LiveTask, stepId: string, claim: StepDoneCall): PendingRequirements {
  let n = 0;
  const plan = extractionPlan(
    claim,
    stepId,
    requirementsInputOf(linesOf(task)),
    () => `pending:${n++}`,
    task.state.steps[stepId]?.stepKind ?? '',
  );
  // Заглушки — словами самой модели: добавленное сверкой зовётся `added:<n>`, как в её ссылках, и
  // отказ «не покрыто» называет то, что модель может исправить.
  const added = plan.reviewed?.added ?? [];
  // Пункт `extracted` того же вызова ссылкой не назвать (схема `acRefs` знает uuid и `added:<n>`):
  // отказ приводит его текст и просит перенести пункт в `requirementsReview.added` (F-155).
  const name = (id: string, i: number, text: string): string =>
    added.includes(id)
      ? `added:${added.indexOf(id)}`
      : `extracted:${i} «${quoteOf(text)}» (an acRefs ref cannot name it: move it into requirementsReview.added and cite it as added:<n>)`;
  return {
    added: added.map((_, i) => `added:${i}`),
    open: plan.extracted.map((r, i) => name(r.id, i, r.text)),
  };
}

/**
 * Деление в точке конца оценки. Единицы — из заявления плана; разбор ревью с ≥ 2 целями —
 * единица на цель (предлагает ядро, по числу разбора); иначе соло. Проверка и решение — всегда
 * строками журнала; принято — политика запуска.
 */
export async function runSplitPoint(
  task: LiveTask,
  step: { stepId: string; def: StepDef },
  claim: StepDoneCall | null,
  scenario: { id: string; steps: readonly StepDef[] },
  env: SplitEnv,
  knownFiles?: Readonly<Record<string, readonly string[]>>,
): Promise<SplitPointResult | null> {
  const proposal = await splitPointProposal(task, step, claim, scenario, env, knownFiles);
  if (!proposal) return null;
  const outcome = proposeSplit(
    task,
    proposal.units,
    { by: proposal.by, stepId: step.stepId },
    proposal.input,
    env,
  );
  if (outcome.decision.verdict !== 'accepted') return { outcome, after: null };
  return { outcome, after: await afterAccept(task, outcome, env) };
}

/**
 * Суд деления всухую из `step_done` (P219): только заявление с единицами в точке деления на
 * оценке; то же предложение и тот же суд, что у `runSplitPoint`, но без строк журнала. Не точка
 * деления или единиц нет — `null`, конец шага идёт прежним путём.
 */
export async function precheckSplitPoint(
  task: LiveTask,
  step: { stepId: string; def: StepDef },
  claim: StepDoneCall,
  scenario: { id: string; steps: readonly StepDef[] },
  env: SplitEnv,
  knownFiles?: Readonly<Record<string, readonly string[]>>,
): Promise<SplitCheckDecision | null> {
  if (!claim.units || claim.units.length === 0) return null;
  const pending = pendingOf(task, step.stepId, claim);
  const proposal = await splitPointProposal(task, step, claim, scenario, env, knownFiles, pending);
  return proposal ? decideSplit(splitInputOf(task, proposal.units, proposal.input, env)) : null;
}

async function splitPointProposal(
  task: LiveTask,
  step: { stepId: string; def: StepDef },
  claim: StepDoneCall | null,
  scenario: { id: string; steps: readonly StepDef[] },
  env: SplitEnv,
  knownFiles?: Readonly<Record<string, readonly string[]>>,
  pending?: PendingRequirements,
): Promise<SplitPointProposal | null> {
  if (task.state.task !== 'estimating' || !isSplitPoint(scenario.steps, step.def)) return null;
  const repos = task.state.created?.repos ?? [];
  // Заявление этого шага — первым: крючок конца шага может прийти раньше строки `step.claimed`.
  const targets = claim?.reviewTargets ?? reviewTargetsOf(linesOf(task));
  const deliverable = deliverableOf(scenario.id, targets ? targets.length : null);
  let units: ProposedUnit[];
  // Автор предложения: заявленные единицы и соло — план (в широком смысле, шаг конца оценки);
  // единица на цель ревью — ядро по счёту разбора.
  let by: ProposalSource['by'] = 'plan';
  if (claim?.units && claim.units.length > 0) units = proposedOfClaim(claim.units, repos);
  else if (step.def.kind === 'intake' && targets && targets.length >= 2) {
    by = 'core';
    units = targets.map((t, i) => ({
      name: `review-${i + 1}`,
      repoKey: repoKeyFor(t.repo, repos),
      // Ревью не правит файлы: своих путей нет, пересечься нечему.
      ownedPaths: [],
      deps: [],
      contract: false,
      estimate: { minutes: null, tokens: null },
    }));
  } else units = soloOf(task);
  // Договор плана ведущего судит только куски, которые план заявил сам (соло без заявления — нет).
  const plan =
    by === 'plan' && claim?.units && claim.units.length > 0 && isLedTask(task)
      ? await planOf(task, step.stepId, claim.units, repos, env, pending)
      : undefined;
  return {
    units,
    by,
    input: { deliverable, ...(knownFiles ? { knownFiles } : {}), ...(plan ? { plan } : {}) },
  };
}

/**
 * Сценарий без точки деления (этап 12, проход по стенду `browser-walk`: один шаг `walk`): оценке
 * негде кончиться, и `estimating` ждало бы вечно. Соло предлагает ядро сразу после единицы 0;
 * проверка и решение — те же строки журнала, принято — политика запуска. Есть точка — `null`.
 */
export async function runSoloWithoutSplitPoint(
  task: LiveTask,
  scenario: { id: string; steps: readonly StepDef[] },
  env: SplitEnv,
): Promise<SplitPointResult | null> {
  if (task.state.task !== 'estimating') return null;
  if (scenario.steps.some((def) => isSplitPoint(scenario.steps, def))) return null;
  const outcome = proposeSplit(
    task,
    soloOf(task),
    { by: 'core', stepId: null },
    { deliverable: deliverableOf(scenario.id, null) },
    env,
  );
  if (outcome.decision.verdict !== 'accepted') return { outcome, after: null };
  return { outcome, after: await afterAccept(task, outcome, env) };
}

/**
 * Задача ведущего (этап 11) — одно правило на деление и крючки ведущего (`conductor-wiring/lead.ts`):
 * профиль ведения в `task.created.lead` или сценарий ведущего — `lead`, `tracker-ticket` со второй
 * версии (первая заморожена без ведения). Сценарий — текущий `scenario.ref`: свёртка ставит его
 * из `task.created` (оценка видит названный при создании), смена сценария его двигает.
 */
export function isLedTask(task: LiveTask | undefined): task is LiveTask {
  if (!task) return false;
  if (task.state.created?.lead) return true;
  const ref = task.state.scenario?.ref;
  return ref?.id === 'lead' || (ref?.id === 'tracker-ticket' && ref.version >= 2);
}

const PIECE_KEYS = ['check', 'role', 'acRefs', 'inputs', 'spec'] as const;

/**
 * id требований, которые сверка этого шага добавила (`requirement.reviewed.added`, по порядку
 * `requirementsReview.added`): ими ядро заменяет ссылки `added:<n>` кусков того же вызова.
 */
function addedBy(task: LiveTask, stepId: string): readonly string[] {
  let added: readonly string[] = [];
  for (const l of linesOf(task)) {
    if (l.kind !== 'requirement.reviewed') continue;
    const d = (l as JournalLine<'requirement.reviewed'>).data;
    if (d.stepId === stepId) added = d.added;
  }
  return added;
}

/** `added:<n>` → id n-го добавленного требования; ссылка мимо списка остаётся как есть (не покрывает ничего). */
function resolveRefs(refs: readonly string[], added: readonly string[]): string[] {
  return refs.map((ref) => {
    const m = ADDED_REQUIREMENT_REF.exec(ref);
    return m ? (added[Number(m[1])] ?? ref) : ref;
  });
}

/** Поля куска плана сверх единицы — по имени куска; пустые не переносятся. */
function piecesOf(
  units: NonNullable<StepDoneCall['units']>,
  added: readonly string[],
): Record<string, PlanPieceExt> {
  const out: Record<string, PlanPieceExt> = {};
  for (const u of units) {
    const ext: Record<string, unknown> = {};
    for (const k of PIECE_KEYS) if (u[k] !== undefined) ext[k] = u[k];
    if (u.acRefs) ext.acRefs = resolveRefs(u.acRefs, added);
    out[u.name] = ext as PlanPieceExt;
  }
  return out;
}

/**
 * Договор плана: открытые требования свёртки (`open`/`unknown`) и реестр проверок каждого
 * репозитория задачи. Реестр не прочитан или порта нет — проверка куска не решается (отказ).
 */
async function planOf(
  task: LiveTask,
  stepId: string,
  claimed: NonNullable<StepDoneCall['units']>,
  repos: NonNullable<LiveTask['state']['created']>['repos'],
  env: SplitEnv,
  pending?: PendingRequirements,
): Promise<NonNullable<SplitFlowInput['plan']>> {
  const registry = new Map<string, ReadonlySet<string>>();
  for (const r of repos) {
    const ids = env.checksOf ? await env.checksOf({ repoKey: r.repoKey, path: r.path }) : null;
    if (ids) registry.set(r.repoKey, new Set(ids));
  }
  const openRequirements = Object.entries(task.state.requirements)
    .filter(([, req]) => req.verdict === 'open' || req.verdict === 'unknown')
    .map(([id]) => id)
    .concat(pending?.open ?? []);
  const added = pending && pending.added.length > 0 ? pending.added : addedBy(task, stepId);
  return {
    contract: {
      resolvesCheck: (repoKey, checkId) => registry.get(repoKey)?.has(checkId) ?? false,
      openRequirements,
    },
    pieces: piecesOf(claimed, added),
  };
}
