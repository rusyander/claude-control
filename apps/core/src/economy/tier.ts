import type { LearnedKey } from '@agentdeck/contracts/core/economy';
import type { ModelTier } from '@agentdeck/contracts/core/scenario';
import {
  EFFORT_NEVER,
  PLANNING_KINDS,
  defaultRoleOf,
  effortRank,
  ceilingOn,
  modelRank,
  topEffort,
} from './tier-ladder.ts';
import { isOverride, overrideFor, type Picked } from './tier-override.ts';
import { admitsFloor, applyPlanFloor, liftCeiling } from './tier-plan-floor.ts';
import { grantFilter } from './route-grants.ts';
import type { GrantIds } from './route-grants.types.ts';
import {
  compatSkipsOf,
  delegateOptionsOf,
  delegateUnderRefusedTop,
  delegationOverlay,
  demotionSkipsOf,
} from './tier-delegate.ts';
import { fusionSlotInput } from './tier-fusion.ts';
import { lowerByRisk, raiseR3Reviewer, type LowerTarget } from './tier-lowering.ts';
import { classReviewerFloor } from './tier-review-class.ts';
import { captureTierInput } from './tier-capture.ts';
import type { TierCapture, TierSite } from './tier-capture.types.ts';
import { routeLabel } from './route-label.ts';
import { applyEscalation, applyPromotion, settleApplied } from './tier-raise.ts';
import { costRank, modelMatches, offersOf, startedHold } from './tier-started.ts';
import type {
  AllowedRoute,
  OverrideRow,
  PickSource,
  RoleSource,
  TierDecision,
  TierInput,
  TierLowering,
  TierPick,
  TierSkip,
} from './tier.types.ts';
import {
  applyStepDown,
  lowerModel,
  splitWindows,
  stepDownBase,
  stepDownBlock,
} from './tier-step-down.ts';

/**
 * Модель шага (03 §Economy, 11 §Policy): единственный судья класса `tier`. Выбор — только внутри
 * разрешённого набора; правка человека побеждает (P35: одно предупреждение, если ревьюер слабее
 * автора); уровень сценария: `ceiling` — модель человека, `raise-for-planning` — усилие плана до
 * `xhigh` (никогда `max`), `lower-if-mechanical` — ступень ниже под теми же проверками и
 * ревьюером не слабее автора; падение на пониженной — повтор на потолке. Подписка раньше
 * платного (P117): окно, отказавшее входу CLI, не уводит шаг на ключ API без «платного при
 * отказе» этой задачи. Маршрут, который окно держит или исчерпало, не выбирается; остальные
 * годные маршруты названы как кандидаты подмены (P110). Правка `set-model`/`set-cli`
 * проверяется этой же функцией. Начатая задача (P169) из-за окна маршрут не меняет: плановый
 * ждёт, годные только предлагаются (`tier-started.ts`). Длинное окно на 99 % (P214) маршрут не
 * держит: шаг идёт ступенью модели ниже на том же маршруте (`tier-step-down.ts`).
 */

export { lowerModel, modelMatches };

const sameRoute = (a: AllowedRoute, b: AllowedRoute): boolean =>
  a.adapter === b.adapter &&
  a.route.kind === b.route.kind &&
  a.route.id === b.route.id &&
  a.modelPattern === b.modelPattern;

export { overrideFor };

const label = (r: AllowedRoute): string => `${r.adapter}/${routeLabel(r.route)}/${r.modelPattern}`;

/**
 * Маршруты шага внутри набора задачи; шаг без списка берёт весь набор. Тот же отбор читает судья
 * формы (`next/lead-gate.ts`): второе ревью без другого переходника в наборе пропускается.
 */
export function candidatesOf(input: Pick<TierInput, 'stepModel' | 'allowed'>): {
  candidates: AllowedRoute[];
  dropped: AllowedRoute[];
} {
  const routes = input.stepModel.routes;
  if (!routes) return { candidates: [...input.allowed], dropped: [] };
  const candidates = routes.filter((r) => input.allowed.some((a) => sameRoute(a, r)));
  const dropped = routes.filter((r) => !input.allowed.some((a) => sameRoute(a, r)));
  return { candidates, dropped };
}

/**
 * Модель на маршруте: правка, потолок задачи, имя без звезды, выбор CLI — только под шаблоном
 * ровно `*`: модель по умолчанию неизвестна, под `claude-*` её не доказать, совместимость откажет.
 */
function modelOn(
  route: AllowedRoute,
  override: Picked,
  ceiling: string | null,
): { model: string | null; source: PickSource } | null {
  if (override.value !== null)
    return modelMatches(route.modelPattern, override.value)
      ? { model: override.value, source: override.source as PickSource }
      : null;
  if (ceiling !== null && modelMatches(route.modelPattern, ceiling))
    return { model: ceiling, source: 'ceiling' };
  if (!route.modelPattern.includes('*')) return { model: route.modelPattern, source: 'route' };
  return route.modelPattern === '*' ? { model: null, source: 'cli-default' } : null;
}

/**
 * Уровень над выбранной моделью — строки роли, иначе сценария: подъём усилия плана или понижение
 * механики.
 */
function applyLevel(
  input: TierInput,
  level: ModelTier,
  pick: TierPick,
  reasons: string[],
  at: Omit<LowerTarget, 'lower'>,
): TierLowering | undefined {
  const ladder = input.ladders?.[pick.route.adapter];
  const kind = input.stepKind;
  if (level === 'ceiling') return probeImplement(input, pick, reasons, at);
  if (level === 'raise-for-planning') {
    if (kind === undefined || !PLANNING_KINDS.has(kind)) {
      reasons.push(
        `tier raise-for-planning ignored: step kind ${kind ?? 'unknown'} is not planning`,
      );
      return;
    }
    if (pick.effortHuman) return;
    const top = topEffort(ladder);
    if (top === null) {
      reasons.push('tier raise-for-planning: no effort ladder for this adapter');
      return;
    }
    if ((effortRank(ladder, pick.effort) ?? -1) < (effortRank(ladder, top) as number)) {
      pick.effort = top;
      pick.effortSource = 'tier';
      pick.applied = 'raised';
      reasons.push(`effort raised to ${top} for ${kind}`);
    }
    return;
  }
  if (level !== 'lower-if-mechanical') return;
  const why: string[] = [];
  if (pick.modelHuman) why.push('model is the user override');
  if (kind === 'review') why.push('a reviewer is never lowered (reviewer ≥ author)');
  if (input.stepChecks?.mid === 'none') why.push('no mid checks verify a lowered step');
  if (input.lowerFailedHere)
    why.push('this step already failed at the lower tier: redo at ceiling');
  // Модель CLI по умолчанию (шаблон `*`, потолка нет) — база та же, что у шага ниже по окну:
  // потолок автоматики лестницы. Раньше `null` не имел ступени, и механика на наборе по умолчанию
  // не понижалась никогда.
  const base = stepDownBase(input, pick.route, pick.model);
  const lower = lowerModel(ladder, base, pick.route.modelPattern);
  if (lower === null)
    why.push(`no rung below ${base ?? 'cli default'} on the ladder inside the route pattern`);
  if (why.length > 0 || lower === null) {
    reasons.push(`tier lower-if-mechanical kept at ceiling: ${why.join('; ')}`);
    return input.risk ? { state: null, by: null, probe: false, holdout: false } : undefined;
  }
  // Этап 18 (P225): риск куска известен — понижение судит риск, выученное и руку единицы.
  if (input.risk) return lowerByRisk(input, pick, { ...at, lower }, reasons, true);
  pick.model = lower;
  pick.modelSource = 'tier';
  pick.applied = 'lowered';
  reasons.push(`model lowered to ${lower} (mechanical step, same checks)`);
  return undefined;
}

/**
 * B7 (этап 18, P225): реализация задачи класса S на уровне `ceiling` при R0/R1 — рука пробы ключа
 * понижения. Без риска на входе, у другой роли, класса или ступени — путь прежний, поля нет.
 */
function probeImplement(
  input: TierInput,
  pick: TierPick,
  reasons: string[],
  at: Omit<LowerTarget, 'lower'>,
): TierLowering | undefined {
  const risk = input.risk;
  if (!risk?.probe || at.role !== 'implement' || input.taskClass !== 'S') return undefined;
  if (risk.tier !== 'R0' && risk.tier !== 'R1') return undefined;
  if (pick.modelHuman || input.stepKind === 'review' || input.lowerFailedHere) return undefined;
  if (input.stepChecks?.mid === 'none') return undefined;
  const base = stepDownBase(input, pick.route, pick.model);
  const lower = lowerModel(input.ladders?.[pick.route.adapter], base, pick.route.modelPattern);
  if (lower === null) return undefined;
  return lowerByRisk(input, pick, { ...at, lower }, reasons, false);
}

/**
 * Ступень ниже по окну у ревью с автором — та же проверка пола на пробной копии выбора: пол
 * отказал или поднял модель обратно — ниже нельзя, ревьюер стал бы слабее автора (P196 поверх P214).
 * `null` — опускать можно (или опускать некуда — это решает `applyStepDown`).
 */
function stepDownBelowAuthor(
  input: TierInput,
  pick: TierPick,
  window: string | null,
): string | null {
  if (input.stepKind !== 'review' || !input.author) return null;
  const probe: TierPick = { ...pick, warnings: [...pick.warnings] };
  const lowered = applyStepDown(input, probe, window, []);
  if (lowered === null) return null;
  // Автор на модели CLI по умолчанию шёл на потолке автоматики: ступень ниже ставит ревьюера ниже
  // него так же, как ниже автора с названной моделью (F-63) — база автора сравнивается явно.
  const floor = reviewerFloor(input, probe, [], true);
  if (floor === null && probe.model === lowered.to) return null;
  return `a rung below (${lowered.from ?? 'cli default'}→${lowered.to}) puts the reviewer below the author`;
}

/**
 * Ревьюер не слабее автора (03:139, P35). Правка человека побеждает с одним предупреждением;
 * иначе модель и усилие поднимаются до автора, а модель автора вне шаблона маршрута — отказ.
 * Модель и усилие сравниваются только на ОДНОЙ лестнице — когда автор и ревьюер на одном CLI
 * (этап 18, G6): слова усилия у каждого CLI свои, `high` Codex и `high` Claude совпали только
 * именем. Между CLI (и у работы делегата) — пол класса способности (P196, `tier-review-class.ts`),
 * когда факты способности переходников есть; нет фактов — только строка «усилие не сравнивалось».
 */
function reviewerFloor(
  input: TierInput,
  pick: TierPick,
  reasons: string[],
  /** Пробная копия под ступень ниже: автор без модели = база автоматики, а не «не сравнивать». */
  authorDefaultIsBase = false,
): { why: string; byClass?: true; byModel?: true } | null {
  const author = input.author;
  if (input.stepKind !== 'review' || !author) return null;
  // Работу писал делегат (этап 18, L5): его ступень не на лестнице D — сравнивается класс.
  if (author.delegated) return classReviewerFloor(input, pick, author, reasons);
  // Ревьюер на другом CLI (второе ревью, этап 18 P2): лестницы разные — тоже класс.
  if (author.adapter !== pick.route.adapter && input.capabilities)
    return classReviewerFloor(input, pick, author, reasons);
  const ladder = input.ladders?.[pick.route.adapter];
  const below: string[] = [];
  let overridden = false;
  const authorModel =
    author.model ?? (authorDefaultIsBase ? stepDownBase(input, pick.route, null) : null);
  if (author.adapter === pick.route.adapter && authorModel !== null) {
    const ra = modelRank(ladder, authorModel);
    // Модель CLI по умолчанию (`null`) стоит на потолке автоматики — та же база, что у понижения
    // механики (`stepDownBase`); иначе ревьюер задачи без выбранной модели прибивался к пониженному
    // автору и становился слабее модели, на которой шёл бы сам.
    const rr = modelRank(ladder, stepDownBase(input, pick.route, pick.model));
    const weaker = ra !== null && (rr === null ? pick.model !== authorModel : rr < ra);
    if (weaker) {
      below.push(`model ${pick.model ?? 'cli default'} < ${authorModel}`);
      if (pick.modelHuman) overridden = true;
      else if (modelMatches(pick.route.modelPattern, authorModel)) {
        pick.model = authorModel;
        pick.modelSource = 'author';
      } else
        return {
          why: `reviewer cannot reach the author's model ${authorModel} on ${label(pick.route)}`,
          byModel: true,
        };
    } else if (ra === null && pick.model !== authorModel)
      reasons.push(`reviewer vs author model not comparable: ${authorModel} is not on the ladder`);
  }
  if (author.adapter !== pick.route.adapter) {
    // Фактов способности нет: класс не сравнить — решение называет, что усилие не сравнивалось.
    reasons.push(
      `reviewer on ${pick.route.adapter} vs author on ${author.adapter}: effort not compared across adapters`,
    );
    return null;
  }
  const ea = effortRank(ladder, author.effort);
  const er = effortRank(ladder, pick.effort);
  if (ea !== null && (er === null || er < ea)) {
    below.push(`effort ${pick.effort ?? 'cli default'} < ${author.effort}`);
    if (pick.effortHuman) overridden = true;
    else {
      pick.effort = author.effort;
      pick.effortSource = 'author';
    }
  }
  if (below.length === 0) return null;
  if (overridden) pick.warnings.push(`reviewer below author by user override: ${below.join(', ')}`);
  else reasons.push(`reviewer raised to the author: ${below.join(', ')}`);
  return null;
}

/** Усилие, выбранное не человеком, никогда не `max`: ступень ниже, до потолка подъёма. */
function clampEffort(input: TierInput, pick: TierPick, reasons: string[]): void {
  if (pick.effort !== EFFORT_NEVER || pick.effortHuman) return;
  const top = topEffort(input.ladders?.[pick.route.adapter]);
  reasons.push(`effort ${EFFORT_NEVER} is never chosen by the core: ${top ?? 'cli default'}`);
  pick.effort = top;
  pick.effortSource = top === null ? 'cli-default' : 'tier';
}

function registered(input: TierInput, route: AllowedRoute): boolean {
  if (!input.registry) return true;
  return input.registry.ofKind(route.route.kind).some((r) => r.id === route.route.id);
}

/**
 * Суд `tier` (P01 — единственный судья класса). Место и приёмник — снятие входа (этап 13, P205):
 * нет приёмника — суд по входу как есть, путь байт-в-байт прежний; есть — `captureTierInput`
 * оборачивает функции входа записью, суд идёт по тем же ответам, запись получает решение.
 */
export function decideTier(input: TierInput, site?: TierSite, capture?: TierCapture): TierDecision {
  if (!capture || !site) return judgeTier(input, false);
  const taken = captureTierInput(input, site, capture);
  const decision = judgeTier(taken.input, false);
  taken.record(decision);
  return decision;
}

/**
 * Верхний выбор, затем делегат (этап 18, §3.4): вердикт `delegate` берёт годного делегата поверх
 * годного верхнего выбора; нет вердикта — путь прежний байт в байт (золотой корпус, P198).
 *
 * Окно D отказало: делегирование — плановый выбор, а не вердикт окна (§3.0 п. 6), так что шаг с
 * вердиктом `delegate` идёт к делегату под ЕГО окном, а не ждёт D. Верхний выбор тогда — суд того
 * же входа без окон (что шаг стоил бы на D); годен он только без окон — значит, держало именно
 * окно. Шаг без вердикта `delegate` по-прежнему ждёт D (P169).
 */
function judgeTier(raw: TierInput, probe: boolean): TierDecision {
  // План-кандидат на маршруте с адресом — своя модель планировщика (P229a, `tier-fusion.ts`).
  const { input, reason } = fusionSlotInput(raw);
  const decision = judgeSet(input, probe);
  return reason === null ? decision : { ...decision, reasons: [...decision.reasons, reason] };
}

function judgeSet(input: TierInput, probe: boolean): TierDecision {
  const top = judgeTop(input, probe);
  if (!input.delegation) return top;
  const listed = candidatesOf(input).candidates;
  // Делегат, которому `compat` отказал бы на запуске (P199/P230) или которого разжаловало обучение
  // (§3.7, P201), снят до выбора — и назван.
  const skips = [...compatSkipsOf(input, listed), ...demotionSkipsOf(input, listed)];
  const named = (d: TierDecision): TierDecision =>
    skips.length === 0 ? d : { ...d, reasons: [...d.reasons, ...skips] };
  const options = delegateOptionsOf(input, listed);
  if (top.ok) return named({ ...top, ...delegationOverlay(input, top, options) });
  if (input.delegation.verdict !== 'delegate' || options.length === 0) return named(top);
  const planned = judgeTop({ ...input, windows: [] }, probe);
  if (!planned.ok) return named(top);
  // Делегат под отказавшим окном D — накладка на плановый выбор; итог собирает этот суд (P01).
  const under = delegateUnderRefusedTop(input, top, planned, options);
  if ('why' in under) return named({ ...top, reasons: [...top.reasons, ...under.why] });
  return named({ ...planned, ...under.overlay });
}

/**
 * Тот же суд клика снаружи суда `tier`: вопрос потерянного входа (P170) предлагает перевод
 * `cli:`/`model:` своим отбором (`conductor/human/login-ask.ts`), и его клик пишет ту же правку.
 */
export function offerFloorKeep(input: TierInput): (offer: string) => boolean {
  return floorKeep(input, false);
}

/** Префикс варианта клика → поле правки, которую клик пишет. */
const OFFER_FIELDS: readonly (readonly [string, 'adapter' | 'model'])[] = [
  ['cli:', 'adapter'],
  ['model:', 'model'],
];

/**
 * Суд над кликом ждущего ревью (этап 18): вариант `cli:<id>` / `model:<id>` судится как правка
 * задачи, которую клик пишет (`override.set` scope task, timing now). Отказ пола ревьюера — вариант
 * не предлагается: клик дал бы `reviewerClass` и шаг упал бы `no-route`; так же ждущий отказ «ниже
 * автора» пробы (F-106). Проба сама вариантов не судит (`probe`) — суд не уходит в глубину. Ревью ли
 * это и есть ли автор, решает один пол (`reviewerFloor`): у шага работы проба отказа пола не даёт.
 */
function floorKeep(input: TierInput, probe: boolean): (offer: string) => boolean {
  if (probe) return () => true;
  const seq = input.overrides.reduce((max, r) => Math.max(max, r.seq), 0) + 1;
  return (offer) => {
    // Вариант `cli:<id>` / `model:<id>` — разбор префикса без регулярного выражения (P32).
    const kind = OFFER_FIELDS.find(([prefix]) => offer.startsWith(prefix));
    const value = kind ? offer.slice(kind[0].length) : '';
    if (!kind || value === '') return true;
    const row: OverrideRow = {
      seq,
      scope: 'task',
      scopeId: input.taskId,
      field: kind[1],
      value,
      timing: 'now',
    };
    const probed = judgeTier({ ...input, overrides: [...input.overrides, row] }, true);
    return probed.ok || probed.reviewerFloor !== true;
  };
}

/**
 * Маршруты, из которых суд шага вообще выбирает: маршруты шага внутри набора (под контуром — его
 * собирает вход), в реестре, не на CLI первого ревьюера, с ролью шага (этап 18, §3.4). Тот же отбор
 * у вариантов клика: маршрут вне него клик бы не взял — шаг кончился бы `no-route`.
 */
function candidatePoolOf(input: TierInput, ids: GrantIds) {
  const { candidates: listed, dropped } = candidatesOf(input);
  const reasons = dropped.map((r) => `step route ${label(r)} is outside the task's allowed set`);
  const unregistered = listed.filter((r) => !registered(input, r));
  for (const r of unregistered) reasons.push(`route ${label(r)} is not in the route registry`);
  const avoid = input.avoidAdapter;
  const avoided = listed.filter((r) => registered(input, r) && r.adapter === avoid);
  for (const r of avoided)
    reasons.push(
      `route ${label(r)} avoided: avoidAdapter ${avoid} is the first reviewer's, the cross review runs on another adapter`,
    );
  // План-кандидат слияния (P229a) идёт только на тройке своего планировщика: прочие названы.
  const slot = input.fusionSlot;
  const notPlanner = slot
    ? listed.filter((r) => registered(input, r) && r.adapter !== avoid && !sameRoute(r, slot.route))
    : [];
  for (const r of notPlanner)
    reasons.push(
      `route ${label(r)} not the planner of fusion slot ${slot!.slot} (${label(slot!.route)})`,
    );
  // Этап 18 (§3.4): роли ведущего не уходят с провайдера по умолчанию; чужая тройка — только свои роли.
  const roleGrants = grantFilter(
    input,
    listed.filter((r) => registered(input, r) && r.adapter !== avoid && !notPlanner.includes(r)),
    ids,
    label,
  );
  reasons.push(...roleGrants.reasons);
  return { dropped, unregistered, avoid, avoided, roleGrants, reasons };
}

/**
 * Пул вариантов клика вне суда `tier` (вопрос потерянного входа, P170): маршруты, из которых суд
 * шага выбирает, тем же отбором (`candidatePoolOf`).
 */
export function offerPoolOf(input: TierInput): AllowedRoute[] {
  const ids = { taskId: input.taskId, unitId: input.unitId, stepId: input.stepId };
  return candidatePoolOf(input, ids).roleGrants.granted;
}

function judgeTop(input: TierInput, probe: boolean): TierDecision {
  const basis = 'modelled' as const;
  const ids = { taskId: input.taskId, unitId: input.unitId, stepId: input.stepId };
  const { dropped, unregistered, avoid, avoided, roleGrants, reasons } = candidatePoolOf(
    input,
    ids,
  );
  // P195: делегат берётся только вердиктом `delegate` (`delegationOverlay`), не ценой.
  if (input.delegation?.verdict !== 'delegate')
    for (const r of roleGrants.delegates)
      reasons.push(`route ${label(r)} held: a delegate is taken only on a delegate verdict`);
  const candidates = roleGrants.granted;
  const row = input.roleRow ?? null;
  // Модель строки роли — выбор человека в настройках ведущего: ниже правки, выше потолка задачи.
  const modelOverride = overrideFor(input.overrides, 'model', ids);
  const model: Picked =
    modelOverride.value === null && row?.row.model
      ? { value: row.row.model, source: row.source }
      : modelOverride;
  // Потолок задачи — по лестнице переходника маршрута: чужая ступень не уходит в его CLI. Шагу
  // плана потолок поднят до пола; маршрут, чей шаблон поднятый потолок не пускает, берёт прежний.
  const ceilings = new Map<string, ReturnType<typeof ceilingOn>>();
  const baseCeilingOf = (adapterId: string) => ceilingOn(input.ladders, adapterId, input.ceiling);
  const ceilingOf = (adapterId: string) => {
    let got = ceilings.get(adapterId);
    if (!got)
      ceilings.set(adapterId, (got = liftCeiling(input, adapterId, baseCeilingOf(adapterId))));
    return got.ceiling;
  };
  const pickOn = (route: AllowedRoute) => {
    const lifted = ceilingOf(route.adapter);
    const base = input.planFloor ? baseCeilingOf(route.adapter).ceiling : lifted;
    const got = modelOn(route, model, lifted);
    // Модель дал поднятый полом потолок — её назвал пол, а не потолок задачи.
    if (got?.source === 'ceiling' && lifted !== base)
      return { ...got, source: 'plan-floor' as const };
    return got ?? (lifted !== base ? modelOn(route, model, base) : null);
  };
  // P214: длинное окно на 99 % не держит маршрут, если на нём есть ступень ниже; нет — держит.
  // Решается до P169 и P117: оба судят уже окончательный набор пропущенных.
  const split = splitWindows(input, candidates);
  const skipped = split.skipped;
  const stepDown = new Map<AllowedRoute, string | null>();
  for (const [route, window] of split.stepDown) {
    const block = stepDownBlock(input, route, pickOn(route)?.model ?? null, model.value !== null);
    if (block === null) stepDown.set(route, window);
    else {
      skipped.push({ route, verdict: 'held' });
      reasons.push(`route ${label(route)} long window ${window ?? 'unnamed'}: ${block}`);
    }
  }
  for (const s of skipped) reasons.push(`route ${label(s.route)} skipped: window ${s.verdict}`);
  // P117: окно отказало входу CLI — ключ API того же переходника только при «платном при отказе».
  const paidBlocked = candidates.filter(
    (r) =>
      r.route.kind === 'api-key' &&
      !input.paidOnRefusal &&
      skipped.some((s) => s.route.adapter === r.adapter && s.route.route.kind === 'cli-login'),
  );
  for (const r of paidBlocked)
    reasons.push(`route ${label(r)} not taken: paid on refusal is off for this task`);
  const usable = candidates.filter(
    (r) => !skipped.some((s) => s.route === r) && !paidBlocked.includes(r),
  );
  const adapter = overrideFor(input.overrides, 'adapter', ids);
  const effort = overrideFor(input.overrides, 'effort', ids);
  const failed: string[] = [];
  const slot = input.fusionSlot;
  if (candidates.length === 0 && slot)
    failed.push(
      slot.unnamed ??
        `no allowed route for fusion slot ${slot.slot}: planner ${label(slot.route)} is not in the set`,
    );
  else if (candidates.length === 0 && avoided.length > 0)
    failed.push(`no allowed route on an adapter other than avoidAdapter ${avoid} for this step`);
  else if (candidates.length === 0 && roleGrants.ungranted.length > 0)
    failed.push('no allowed route is granted the role of this step');
  else if (candidates.length === 0) failed.push('no allowed route for this step');
  else if (usable.length === 0) failed.push('every allowed route of this step is held or blocked');
  const byAdapter = usable.filter((r) => adapter.value === null || r.adapter === adapter.value);
  if (usable.length > 0 && byAdapter.length === 0) {
    // Закреплённый CLI есть в наборе, но суд ролей отбросил его тройки (`roleGrants.ungranted`): отказ
    // называет роли, а не «нет в наборе» (F-118).
    const pinnedUngranted = roleGrants.ungranted.some((r) => r.adapter === adapter.value);
    failed.push(
      adapter.value === avoid
        ? `adapter ${adapter.value} (${adapter.source}) is avoidAdapter: the cross review never runs on the first reviewer's adapter`
        : pinnedUngranted
          ? `adapter ${adapter.value} (${adapter.source}): its routes are not granted the role of this step; set-route with roles grants it`
          : `adapter ${adapter.value} (${adapter.source}) is not in the allowed set`,
    );
  }
  // Пол плана (P213): маршрут, чей шаблон пускает модель пола, — раньше; подписка всё равно раньше ключа.
  const admits = (r: AllowedRoute): number => (admitsFloor(input, r) ? 0 : 1);
  const ranked = [...byAdapter].sort(
    (a, b) => costRank(a) - costRank(b) || (input.planFloor ? admits(a) - admits(b) : 0),
  );
  let fits = ranked.map((route) => ({ route, pick: pickOn(route) })).filter((x) => x.pick !== null);
  // P169: у начатой задачи окно маршрут не двигает — плановый (выбор без окон) ждёт.
  const pool = candidates.filter((r) => adapter.value === null || r.adapter === adapter.value);
  const keep = floorKeep(input, probe);
  const hold = startedHold(input, pool, usable, skipped, (r) => pickOn(r) !== null, keep);
  if (hold?.kind === 'keep' && fits[0] && fits[0].route !== hold.route)
    reasons.push(
      `route ${label(hold.route)} kept: a started task stays on the route of its session (P169)`,
    );
  if (hold?.kind === 'paid')
    reasons.push(`route ${label(hold.route)} taken: paid on refusal is on for this task (P117)`);
  if (hold?.kind === 'paid' || hold?.kind === 'keep') {
    fits = [
      ...fits.filter((f) => f.route === hold.route),
      ...fits.filter((f) => f.route !== hold.route),
    ];
  }
  // Модель судится и тогда, когда переходник уже отказан: человек видит оба препятствия разом.
  const modelPool = byAdapter.length > 0 ? byAdapter : usable;
  const modelFits = modelPool.some((route) => pickOn(route) !== null);
  if (modelPool.length > 0 && (byAdapter.length > 0 ? fits.length === 0 : !modelFits))
    failed.push(
      model.value === null
        ? 'no model named: a pattern other than * needs a model override or a task ceiling'
        : `model ${model.value} (${model.source}) matches no allowed route pattern`,
    );
  const alternatives = fits.slice(1).map((f) => f.route);
  const counts = {
    allowed: input.allowed.length,
    dropped: dropped.length + unregistered.length,
    skipped: skipped.length,
    paidBlocked: paidBlocked.length,
    alternatives: alternatives.length,
    // Число есть только у шага с исключённым переходником: по нему факты шага узнают второе ревью.
    ...(avoid === undefined ? {} : { avoided: avoided.length }),
    // Число есть только у задачи с провайдером по умолчанию (этап 18): старые решения те же.
    ...(input.defaultAdapter === undefined && roleGrants.ungranted.length === 0
      ? {}
      : { ungranted: roleGrants.ungranted.length }),
  };
  const chosen = fits[0];
  const started = input.started === true;
  const refuse = (
    why: string[],
    extra: {
      alternatives?: AllowedRoute[];
      waits?: TierSkip;
      offers?: string[];
      reviewerClass?: true;
      reviewerFloor?: true;
      modelsUnread?: true;
    } = {},
  ): TierDecision => ({
    ok: false,
    reasons: [...why, ...reasons],
    dropped: [...dropped, ...unregistered],
    skipped,
    alternatives,
    numbers: counts,
    basis,
    started,
    ...extra,
  });
  if (hold?.kind === 'wait') {
    const verdict = hold.skip ? `window ${hold.skip.verdict}` : 'held';
    // Этап 18: CLI, допущенный не к роли шага (по умолчанию — только второе ревью), кликом не
    // предлагается; путь человеку назван — `set-route` с ролями тройки.
    const unoffered = [
      ...new Set(
        roleGrants.ungranted.map((r) => r.adapter).filter((a) => a !== hold.planned.adapter),
      ),
    ];
    return refuse(
      [
        `route ${label(hold.planned)} ${verdict}: a started task waits for it and never switches route, model or CLI without a click (P169)`,
        ...(unoffered.length > 0
          ? [
              `not offered: ${unoffered.map((a) => `cli:${a}`).join(', ')} not granted the role of this step; set-route with roles on its triple grants it`,
            ]
          : []),
      ],
      {
        // Шаг ждёт плановый маршрут: все годные — только предложения человеку.
        alternatives: fits.map((f) => f.route),
        ...(hold.skip ? { waits: hold.skip } : {}),
        offers: hold.offers,
      },
    );
  }
  if (failed.length > 0 || !chosen)
    return refuse(
      failed,
      // Отказ слота слияния из-за непрочитанного списка моделей: признак для исполнителя (F-137),
      // а не повод искать фразу в тексте причины.
      candidates.length === 0 && slot?.unread === true ? { modelsUnread: true } : {},
    );
  const sized: TierInput = { ...input, ceiling: ceilingOf(chosen.route.adapter) };
  const ceilingWhy = ceilings.get(chosen.route.adapter)?.reason;
  if (ceilingWhy) reasons.push(ceilingWhy);
  const first = chosen.pick as { model: string | null; source: PickSource };
  let effortSource: PickSource = 'cli-default';
  if (effort.source) effortSource = effort.source;
  else if (row?.row.effort) effortSource = row.source;
  else if (input.stepModel.effort) effortSource = 'step';
  const pick: TierPick = {
    route: chosen.route,
    model: first.model,
    modelSource: first.source,
    effort: effort.value ?? row?.row.effort ?? input.stepModel.effort ?? null,
    effortSource,
    applied: 'ceiling',
    warnings: [],
    modelHuman: model.value !== null,
    effortHuman: effort.value !== null,
  };
  const role = input.role !== undefined ? input.role : defaultRoleOf(input.stepKind);
  const baseModel = pick.model;
  const project = input.project ?? null;
  const learnedKey: LearnedKey | null =
    project === null || input.stepKind === undefined
      ? null
      : {
          project,
          stepKind: input.stepKind,
          adapter: pick.route.adapter,
          route: pick.route.route.id,
          model: pick.model,
          ...(role ? { role } : {}),
        };
  const level = row?.row.tier ?? input.stepModel.tier;
  if (row) reasons.push(`role ${role ?? 'none'}: ${row.source} row ${level}`);
  // Эскалация шагает от ступени прошлой попытки — уровень её уже решил.
  const lowering = input.escalation
    ? undefined
    : applyLevel(input, level, pick, reasons, { key: learnedKey, role });
  // Подъём (обучение, эскалация) упирается в потолок задачи на лестнице выбранного переходника.
  const promotion = applyPromotion(sized, pick, learnedKey, reasons, modelMatches);
  const preEscalation = { model: pick.model, effort: pick.effort };
  const escalation = applyEscalation(sized, pick, reasons, modelMatches);
  // Источник «эскалация» — только когда она сдвинула выбор: у потолка или вне шаблона выбор тот
  // же, и его по-прежнему назвала строка роли или сценарий.
  const escalated =
    escalation !== null &&
    (pick.model !== preEscalation.model || pick.effort !== preEscalation.effort);
  if (promotion || escalation) settleApplied(sized, pick, baseModel);
  // Пол плана — после подъёмов: эскалация не выше потолка автоматики, но пол она не роняет.
  const unlifted =
    first.source === 'plan-floor'
      ? (modelOn(chosen.route, model, baseCeilingOf(chosen.route.adapter).ceiling)?.model ?? null)
      : undefined;
  const planFloor = applyPlanFloor(input, pick, reasons, unlifted);
  const floor = reviewerFloor(input, pick, reasons);
  if ((floor?.byClass || floor?.byModel) && candidates.length > 1) {
    // F-62, F-80: на выбранном маршруте нет ступени класса автора (или модели автора на том же CLI) —
    // следующий маршрут пула судится так же (тот же суд без этого маршрута); годного нет — прежний
    // отказ.
    const rest = (r: AllowedRoute) => !sameRoute(r, chosen.route);
    // F-130: начатая задача со своего маршрута без клика не уходит — шаг ждёт, а следующие маршруты
    // набора предлагаются человеку (P169), как при окне.
    const on = input.startedOn;
    if (
      started &&
      on &&
      on.adapter === chosen.route.adapter &&
      on.route.kind === chosen.route.route.kind &&
      on.route.id === chosen.route.route.id
    ) {
      const waits: TierSkip = { route: chosen.route, verdict: 'held' };
      skipped.push(waits);
      counts.skipped = skipped.length;
      return refuse(
        [
          floor.why,
          `route ${label(chosen.route)} held: a started task waits and never switches route, model or CLI without a click (P169)`,
        ],
        {
          waits,
          offers: offersOf(input, chosen.route, usable, keep),
          ...(probe ? { reviewerFloor: true as const } : {}),
        },
      );
    }
    const next = judgeTop(
      {
        ...input,
        allowed: input.allowed.filter(rest),
        stepModel: input.stepModel.routes
          ? { ...input.stepModel, routes: input.stepModel.routes.filter(rest) }
          : input.stepModel,
      },
      probe,
    );
    // Следующий маршрут, который ждёт окно (или предлагает клик), — ответ: отказ класса первого
    // маршрута пропустил бы второе ревью, хотя маршрут, державшийся окном, его берёт (F-81).
    if (next.ok || next.waits || next.offers?.length)
      return {
        ...next,
        reasons: [`route ${label(chosen.route)} left: ${floor.why}`, ...next.reasons],
      };
  }
  if (floor !== null)
    return refuse([floor.why], {
      ...(floor.byClass ? { reviewerClass: true as const } : {}),
      ...(probe ? { reviewerFloor: true as const } : {}),
    });
  // B4 (этап 18): ревью куска R3 — верх усилия; правку человека не трогает.
  raiseR3Reviewer(input, pick, reasons);
  clampEffort(input, pick, reasons);
  let steppedDown: ReturnType<typeof applyStepDown> = null;
  if (stepDown.has(chosen.route)) {
    const window = stepDown.get(chosen.route) ?? null;
    const belowAuthor = stepDownBelowAuthor(input, pick, window);
    if (belowAuthor !== null) {
      // Ступень ниже сделала бы ревьюера слабее автора — пол ревьюера главнее окна: шаг ждёт.
      // Сам суд маршрут не меняет (P169), но клик человека должен быть возможен: годные маршруты
      // набора — предложения ждущего экрана, как у ожидания планового маршрута.
      const waits: TierSkip = { route: chosen.route, verdict: 'held' };
      skipped.push(waits);
      counts.skipped = skipped.length;
      return refuse([`route ${label(chosen.route)} window held: ${belowAuthor}`], {
        waits,
        offers: offersOf(input, chosen.route, usable, keep),
        // Проба клика: такое ожидание — тот же отказ пола, `floorKeep` не предлагает клик в него (F-106).
        // Только ревью: `stepDownBelowAuthor` у шага работы всегда `null`, но флаг называет вид шага явно.
        ...(probe && input.stepKind === 'review' ? { reviewerFloor: true as const } : {}),
      });
    }
    steppedDown = applyStepDown(input, pick, window, reasons);
    if (steppedDown === null) {
      // Уровни уже опустили выбор до низа шаблона: ниже некуда — шаг ждёт окно. Как и ожидание
      // ниже автора: маршрут суд не меняет (P169), годные маршруты набора — клик человека.
      const waits: TierSkip = { route: chosen.route, verdict: 'held' };
      skipped.push(waits);
      counts.skipped = skipped.length;
      return refuse(
        [
          `route ${label(chosen.route)} window held: long window and no rung below ${pick.model ?? 'cli default'} inside ${chosen.route.modelPattern}`,
        ],
        {
          waits,
          offers: offersOf(input, chosen.route, usable, keep),
          // Как и «ниже автора» выше: флаг ставит только ожидание ревью, у шага работы клик остаётся (F-82).
          ...(probe && input.stepKind === 'review' ? { reviewerFloor: true as const } : {}),
        },
      );
    }
  }
  let roleSource: RoleSource = row ? row.source : 'scenario';
  if (promotion && promotion.rungs > 0) roleSource = 'learned-promotion';
  if (escalated) roleSource = 'escalation';
  if (pick.modelHuman || pick.effortHuman) roleSource = 'human';
  // Платный маршрут выбран — потому что подписки в наборе шага нет или человек его назвал.
  const viaKey = pick.route.route.kind === 'api-key';
  reasons.push(
    `route ${label(pick.route)}${viaKey ? '' : ' (no paid key first)'}`,
    `model ${pick.model ?? 'cli default'} from ${pick.modelSource}`,
  );
  const ladder = input.ladders?.[pick.route.adapter];
  const override = [adapter.source, model.source, effort.source].some(isOverride);
  // Выбранный маршрут берётся из реестра по id решения: его нет — ошибка, не тихий выбор.
  const caps = input.registry?.require(pick.route.route.id).caps;
  return {
    ok: true,
    adapter: pick.route.adapter,
    route: pick.route.route,
    modelPattern: pick.route.modelPattern,
    model: pick.model,
    effort: pick.effort,
    sources: {
      adapter: adapter.source ?? 'route',
      model: pick.modelSource,
      effort: pick.effortSource,
    },
    asked: level,
    applied: pick.applied,
    warnings: pick.warnings,
    learning: override ? 'override' : 'counted',
    role,
    roleSource,
    escalation,
    promotion,
    learnedKey,
    ...(planFloor ? { planFloor } : {}),
    ...(steppedDown ? { stepDown: steppedDown } : {}),
    // Этап 18 (P225): риск куска и понижение по нему — только у входа с риском (золотой корпус тот же).
    ...(input.risk ? { risk: { tier: input.risk.tier, workKind: input.risk.workKind } } : {}),
    ...(lowering ? { lowering } : {}),
    dropped: [...dropped, ...unregistered],
    skipped,
    alternatives,
    started,
    reasons,
    numbers: {
      ...counts,
      modelRank: modelRank(ladder, pick.model) ?? -1,
      effortRank: effortRank(ladder, pick.effort) ?? -1,
      authorRank: modelRank(ladder, input.author?.model ?? null) ?? -1,
      warnings: pick.warnings.length,
      ...(caps ? { offline: caps.offline ? 1 : 0 } : {}),
    },
    basis,
  };
}
