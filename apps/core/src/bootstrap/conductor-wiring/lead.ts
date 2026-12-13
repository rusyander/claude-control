import type { ReconMap, TaskClass } from '@agentdeck/contracts/core/lead';
import type { EscalationCause } from '../../economy/tier.types.ts';
import type { StepDoneCall } from '@agentdeck/contracts/core/model-tools';
import type { CheckRegistry } from '@agentdeck/contracts/core/records';
import {
  classSignalsOf,
  decideClass,
  humanClassOf,
  journalClass,
  lastClassDecision,
  leadConfigOf,
  leadSettingsFor,
  proposeSoloIfDue,
  touchedUnitsOf,
} from '../../conductor/classify/index.ts';
import { chatOpeningOf } from '../../conductor/estimate/index.ts';
import { raiseHumanPoint } from '../../conductor/human/raise.ts';
import { isLedTask } from '../../conductor/split/index.ts';
import {
  cardFromClaim,
  classAsk,
  decideIntake,
  intakeAsk,
  intakeSourcesOf,
  journalCard,
  journalIntakeDecision,
  sourceDigestOf,
  type AcceptanceRow,
} from '../../conductor/intake/index.ts';
import type {
  BriefSection,
  ConductorHooks,
  HookVerdict,
  StepCtx,
} from '../../conductor/run/run.types.ts';
import {
  fusionPart,
  planHandoffPart,
  previousAttemptPart,
  reconMapPart,
  type FusionBriefRef,
} from '../../context/brief/index.ts';
import { fusionCandidatesOf, fusionPinned, isFusionDefId } from '../../conductor/fusion/index.ts';
import { maskSink } from '../../context/sinks/index.ts';
import type { TaskFoldState } from '../../journal/reduce/reduce.types.ts';
import type { LiveTask } from '../../journal/resume.ts';
import type { ConductorWiringDeps } from './conductor-wiring.types.ts';
import type { SplitEnv } from '../../conductor/estimate/index.ts';
import { commandOfRegistry, fixBriefText, gateRefusalOf, type CommandOf } from './fix-brief.ts';
import { PLAN_HANDOFF_KINDS, planHandoffOf } from './plan-handoff.ts';
import { registryChecksOf, splitEnvFor } from './split.ts';

/**
 * Зона F этапа 11 — ведущий: приём (W2-6), карта разведки (W2-7), класс и форма (W2-8). Крючки
 * подключаются здесь и только здесь (порядок — `ZONE_ORDER`, после требований: строки требований
 * шага разбора уже записаны, когда собирается карточка).
 *
 * - `preStep` — карта разведки в бриф плана (и работы, если плана не было), прошлая попытка шага,
 *   поднятого после провала (W2-10: запись провала по id, не пересказ), передача плана в бриф
 *   шага работы (D7: `handoff` шага плана и кусок единицы — `plan-handoff.ts`), замечания ревью
 *   и отказ публикации в бриф правки (`fix-brief.ts`) — любой задаче, ревью по ссылке тоже.
 * - `postStep` разведки — признаки по карте и реестру профиля → суд класса (`classify`), вопрос
 *   класса при `classify` в `alwaysAsk`, деление «одна единица», если класс снял план.
 * - `postStep` разбора — карточка из заявления → суд приёма (`intake`): сама или ОДИН вопрос.
 *
 * Работают только у задач ведущего (`task.created.lead` — его пишет оценка `lead` и
 * `tracker-ticket@2`): у прочих сценариев форма не меняется.
 */

const ok: HookVerdict = { ok: true };
const SHAPED_KINDS = new Set(['plan', 'work']);
const FIX_FROM = 'conductor-wiring/fix-brief';

/**
 * Почему прошлая попытка провалилась — строка вводной. Возврат от делегата (этап 18): вводная — требования и
 * красный вывод, а не разговор делегата.
 */
const WHY_TEXT: Record<EscalationCause['why'], string> = {
  'red-check': 'a check went red',
  'lowered-failure': 'a lowered tier failed this step',
  'delegated-failure':
    'a delegate failed a verification rung of this step; the redo runs on the default provider',
};

function mapOf(state: TaskFoldState): { map: ReconMap; stepId: string } | null {
  let best: { seq: number; map: ReconMap; stepId: string } | null = null;
  for (const [stepId, step] of Object.entries(state.steps)) {
    const map = step.claim?.call.map;
    if (step.stepKind === 'research' && map && (!best || step.claim!.seq > best.seq))
      best = { seq: step.claim!.seq, map, stepId };
  }
  return best ? { map: best.map, stepId: best.stepId } : null;
}

function planRan(state: TaskFoldState): boolean {
  return Object.values(state.steps).some((s) => s.stepKind === 'plan' && s.state === 'done');
}

async function registryOf(
  deps: ConductorWiringDeps,
  task: LiveTask,
): Promise<CheckRegistry | null> {
  const repo = task.state.created?.repos[0];
  if (!repo) return null;
  const profile = await deps.verifier.profile.profileOf(repo);
  return 'value' in profile ? profile.value.registry : null;
}

/**
 * Команды проверок для брифа правки после красной финальной проверки: реестр профиля репозитория
 * единицы. Верификатора нет (сборка в тестах) или профиль не прочитан — `undefined`: строки брифа
 * называют проверку по id и говорят, что команды нет.
 */
async function gateCommandsOf(
  deps: ConductorWiringDeps,
  task: LiveTask,
  unitId: string,
): Promise<CommandOf | undefined> {
  const repos = task.state.created?.repos ?? [];
  const key = task.state.units[unitId]?.repoKey;
  const repo = repos.find((r) => r.repoKey === key) ?? repos[0];
  if (!repo) return undefined;
  const checks = await registryChecksOf(deps, repo);
  return 'value' in checks ? commandOfRegistry(checks.value) : undefined;
}

function rowsOf(state: TaskFoldState): AcceptanceRow[] {
  return Object.entries(state.requirements)
    .sort((a, b) => a[1].ordinal - b[1].ordinal)
    .map(([id, r]) => ({ id, text: r.text, source: r.source }));
}

/**
 * Планы-кандидаты для судьи (P229b): шаг плана единицы задачи с закреплённым слиянием, не сам
 * кандидат и не план куска деления — тот же признак, что у суда `step_done` (`fusionJudgementOf`),
 * и тот же сбор (`fusionCandidatesOf`), так что бриф, проверка вердикта и `fusion.judged` согласны.
 */
function fusionRefOf(state: TaskFoldState, s: StepCtx): FusionBriefRef | null {
  if (s.def.kind !== 'plan' || !fusionPinned(state) || isFusionDefId(s.def.id)) return null;
  if ((state.units[s.unitId]?.splitId ?? null) !== null) return null;
  const found = fusionCandidatesOf(state);
  return {
    candidates: found.proposed.map((c) => ({
      label: c.label,
      adapter: c.adapter,
      routeId: c.route.id,
      model: c.model,
      units: c.units.map((u) => ({
        name: u.name,
        role: u.role,
        ownedPaths: u.ownedPaths,
        deps: u.deps,
        check: u.check,
        acRefs: u.acRefs,
        interface: u.spec?.interface,
      })),
    })),
    failed: found.failed.map((f) => ({ label: f.label, reason: f.reason })),
  };
}

/** Карта, прошлая попытка, передача плана, планы-кандидаты и бриф правки в бриф шага. */
function briefSections(
  deps: ConductorWiringDeps,
  task: LiveTask,
  s: StepCtx,
  commandOf?: CommandOf,
): BriefSection[] {
  const out: BriefSection[] = [];
  const found = mapOf(task.state);
  if (found && SHAPED_KINDS.has(s.def.kind) && (s.def.kind === 'plan' || !planRan(task.state))) {
    const part = reconMapPart(found.map, found.stepId);
    if (part) out.push(part);
  }
  const tier = s.routing?.tier;
  const cause = tier?.ok ? tier.escalation?.cause : undefined;
  if (tier?.ok && cause) {
    const part = previousAttemptPart({
      stepId: cause.stepId,
      recordId: cause.recordId,
      why: WHY_TEXT[cause.why],
      tier: [tier.model, tier.effort].filter((x) => x !== null).join(' ') || null,
    });
    if (part) out.push(part);
  }
  if (PLAN_HANDOFF_KINDS.has(s.def.kind)) {
    const ref = planHandoffOf(task.state, s.unitId);
    const part = ref ? planHandoffPart(ref) : null;
    if (part) out.push(part);
  }
  const fusion = fusionRefOf(task.state, s);
  const fusionBrief = fusion ? fusionPart(fusion) : null;
  if (fusionBrief) out.push(fusionBrief);
  if (s.def.kind === 'fix') {
    // Строки мерятся под той же маской, что наложит бриф (`renderPart` с секретами окружения
    // сессии): короткий секрет маска удлиняет, и меренные до неё замечания у предела пробивали
    // корзину `unit-state`. Одна маска — и для меры, и для текста секции; она идемпотентна —
    // `renderPart` уже замаскированное не удлиняет.
    // Запас (`briefReserve`, короткие значения пина) только мерится: ключ маршрута бриф сессии
    // замаскирует, а маскировать им здесь нельзя — под несекретным именем и обычные слова.
    const known = deps.economy?.briefKnown?.(task, s) ?? [];
    // Страж среза (`briefGuard`, все значения пина) — тоже не маска: срез лишь не оставляет их начало.
    const reserve = deps.economy?.briefReserve?.(task, s) ?? [];
    const guard = deps.economy?.briefGuard?.(task, s) ?? [];
    const mask = (line: string): string =>
      maskSink(deps.registry.mask(line).text, 'brief', known).text;
    const text = fixBriefText(task.state, s.unitId, s.stepId, commandOf, mask, reserve, guard);
    if (text) out.push({ id: 'findings', text: mask(text), from: FIX_FROM });
  }
  return out;
}

/** Суд класса и, если нужно, вопрос класса; возвращает решённый класс. */
function judgeClass(
  task: LiveTask,
  deps: ConductorWiringDeps,
  input: { map: ReconMap | null; registry: CheckRegistry | null; proposal: TaskClass | null },
  inputs: readonly number[],
  stepId: string,
): TaskClass {
  const settings = leadSettingsFor(task.state, leadConfigOf(deps.layout)).settings;
  const items = Math.max(1, intakeSourcesOf(task).length);
  const signals = classSignalsOf({ map: input.map, registry: input.registry, items });
  // Человек уже назвал класс — его ответ остаётся входом и повторного суда: модель ниже него не
  // опустит, и второй вопрос о том же не нужен.
  const human = humanClassOf(task.state, task.taskId);
  const decision = decideClass({
    signals,
    thresholds: settings.classThresholds,
    proposal: input.proposal,
    human,
  });
  journalClass(task, decision, inputs, stepId);
  if (human === null && settings.alwaysAsk.includes('classify'))
    raiseHumanPoint(
      task,
      classAsk(task.taskId, decision.class, decision.reasons.join('; '), task.state.created?.lang),
    );
  return decision.class;
}

async function afterRecon(
  task: LiveTask,
  deps: ConductorWiringDeps,
  env: () => SplitEnv,
  s: StepCtx,
  claim: StepDoneCall | null,
): Promise<Record<string, unknown>> {
  const map = claim?.map ?? null;
  // Карты нет — класса нет: судить по пустому списку файлов значило бы «S» без единого признака.
  if (!map) return { lead: 'recon step reported no map: the class stays undecided' };
  const registry = await registryOf(deps, task);
  const seq = task.state.steps[s.stepId]?.claim?.seq;
  const cls = judgeClass(
    task,
    deps,
    { map, registry, proposal: claim?.classProposal ?? null },
    seq === undefined ? [] : [seq],
    s.stepId,
  );
  const solo = await proposeSoloIfDue(task, env(), {
    stepId: s.stepId,
    defId: s.def.id,
  });
  return { taskClass: cls, solo: solo?.kind ?? null };
}

async function afterIntake(
  task: LiveTask,
  deps: ConductorWiringDeps,
  env: () => SplitEnv,
  s: StepCtx,
  claim: StepDoneCall,
): Promise<{ verdict: HookVerdict; facts: Record<string, unknown> }> {
  const state = task.state;
  const sources = intakeSourcesOf(task);
  const found = mapOf(state);
  const registry = await registryOf(deps, task);
  const units = touchedUnitsOf(found?.map ?? null, registry);
  const digest = sourceDigestOf(sources, chatOpeningOf(task) ?? state.created?.title ?? '');
  const built = cardFromClaim(claim, found?.map ?? null, rowsOf(state), units, digest);
  if (!built.ok)
    return {
      verdict: {
        ok: false,
        stop: 'step',
        code: 'intake-card-refused',
        reason: built.issues.join('; '),
      },
      facts: {},
    };
  const settings = leadSettingsFor(state, leadConfigOf(deps.layout)).settings;
  const decision = decideIntake({ sources, card: built.card, alwaysAsk: settings.alwaysAsk });
  const claimSeq = state.steps[s.stepId]?.claim?.seq;
  const inputs = claimSeq === undefined ? [] : [claimSeq];
  const decisionSeq = journalIntakeDecision(task, decision, built.card, inputs, s.stepId, sources);
  // Модель подняла класс на разборе: повторный суд над теми же признаками (понизить не может).
  const proposal = claim.classProposal ?? null;
  const last = lastClassDecision(task);
  if (proposal !== null && last !== null && proposal !== last.class)
    judgeClass(task, deps, { map: found?.map ?? null, registry, proposal }, inputs, s.stepId);
  if (decision.verdict === 'ask') {
    const raised = raiseHumanPoint(task, intakeAsk(task.taskId, built.card, state.created?.lang));
    return { verdict: ok, facts: { intake: 'ask', ask: raised.kind } };
  }
  journalCard(task, built.card, null, decisionSeq);
  const solo = await proposeSoloIfDue(task, env(), {
    stepId: s.stepId,
    defId: s.def.id,
  });
  return { verdict: ok, facts: { intake: 'auto', solo: solo?.kind ?? null } };
}

export function leadHooks(deps: ConductorWiringDeps): ConductorHooks {
  return leadHooksWith(deps, () => splitEnvFor(deps));
}

/** Те же крючки над данной средой деления (тест подставляет стенд зоны D, как `splitHooksWith`). */
export function leadHooksWith(deps: ConductorWiringDeps, env: () => SplitEnv): ConductorHooks {
  return {
    async preStep(s) {
      const task = deps.registry.live(s.taskId);
      if (!task) return { verdict: ok, sections: [] };
      // Прошлая попытка и бриф правки — любой задаче; карта — только задаче ведущего.
      const commandOf =
        s.def.kind === 'fix' && gateRefusalOf(task.state, s.unitId)
          ? await gateCommandsOf(deps, task, s.unitId)
          : undefined;
      return { verdict: ok, sections: briefSections(deps, task, s, commandOf) };
    },
    async postStep(s, claim) {
      const task = deps.registry.live(s.taskId);
      if (!isLedTask(task) || task.state.task !== 'estimating') return { verdict: ok, facts: {} };
      if (s.def.kind === 'research')
        return { verdict: ok, facts: await afterRecon(task, deps, env, s, claim) };
      if (s.def.kind === 'intake' && claim && !task.state.lead?.card)
        return afterIntake(task, deps, env, s, claim);
      return { verdict: ok, facts: {} };
    },
    // Ядро снято между пропуском плана и делением (D6): после подъёма задача стоит на ожидании
    // деления, которого нет, — проверка «пора ли соло» идёт снова.
    async onEstimateWait(taskId) {
      const task = deps.registry.live(taskId);
      if (!isLedTask(task) || task.state.task !== 'estimating') return;
      if (Object.keys(task.state.splits).length > 0) return;
      await proposeSoloIfDue(task, env(), { stepId: null, defId: null });
    },
  };
}
