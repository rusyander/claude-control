import type { Capability } from '@agentdeck/contracts/core/capability';
import { capabilityOf, compareCapability, meetsFloor } from './capability/index.ts';
import type { DelegateCandidate } from './delegate/index.ts';
import { grantFilter } from './route-grants.ts';
import { routeLabel } from './route-label.ts';
import { modelRank } from './tier-ladder.ts';
import { costRank, modelMatches } from './tier-started.ts';
import { splitWindows } from './tier-step-down.ts';
import type { AllowedRoute, TierDecision, TierDelegation, TierInput } from './tier.types.ts';

/**
 * Делегат внутри суда `tier` (этап 18, §3.4, P1): тройки набора с ограниченными ролями, пускающие
 * роль шага (`grantFilter` `delegates`), берутся ТОЛЬКО по вердикту `delegate` суда
 * `economy/delegate` (P195). Порядок: окно (занятый слот делегата — пропуск, шаг берёт верхний
 * выбор и не ждёт, S5) → класс не ниже пола → цена [платный, офлайн, класс]: среди равных — самый
 * слабый класс, который пол пускает. Модель делегата — своя (точный шаблон, иначе первая модель,
 * которую маршрут обслуживает), никогда не имя ступени D: потолок задачи к делегату не относится.
 */

const label = (r: AllowedRoute): string => `${r.adapter}/${routeLabel(r.route)}/${r.modelPattern}`;

/** Метка тройки набора делегата — ключ `TierInput.demotedBy` и имя в причинах пропуска. */
export const delegateLabelOf = label;

export interface DelegateOption {
  route: AllowedRoute;
  model: string | null;
  capability: Capability;
  /** Модель не названа: шаблон не точный, маршрут своих моделей не сообщил. */
  unnamed: boolean;
}

function registered(input: TierInput, route: AllowedRoute): boolean {
  if (!input.registry) return true;
  return input.registry.ofKind(route.route.kind).some((r) => r.id === route.route.id);
}

/** Модель делегата: точный шаблон, иначе первая обслуживаемая под шаблоном; `*` — модель CLI. */
function delegateModel(input: TierInput, route: AllowedRoute): string | null | undefined {
  if (!route.modelPattern.includes('*')) return route.modelPattern;
  const served = input.servedModels?.(route.route.id) ?? null;
  const hit = served?.find((m) => modelMatches(route.modelPattern, m));
  if (hit) return hit;
  // `*` без названной модели — «модель CLI» только у входа CLI: маршрут с адресом (свой сервер, ключ
  // API) без модели отказывает сеансу на старте (`needs a concrete model`), такой делегат снят.
  return route.modelPattern === '*' && viaCliLogin(input, route) ? null : undefined;
}

/**
 * Маршрут идёт через вход самого CLI: так судит и аренда (`modelRequired`, `caps.binding.via`).
 * Реестр назвал привязку — верно она; реестра или привязки нет — вид маршрута набора (`cli-login`).
 */
function viaCliLogin(input: TierInput, route: AllowedRoute): boolean {
  const caps = input.registry?.ofKind(route.route.kind).find((x) => x.id === route.route.id)?.caps;
  return caps?.binding ? caps.binding.via === 'cli-login' : route.route.kind === 'cli-login';
}

/** Класс модели на маршруте: факты поставщика — только у маршрутов самого поставщика. */
export function capabilityOn(
  input: Pick<TierInput, 'capabilities' | 'routeCapabilities' | 'machineCapabilities'>,
  route: AllowedRoute,
  model: string | null,
): Capability {
  const vendor = route.route.kind === 'cli-login' || route.route.kind === 'api-key';
  const facts = vendor ? input.capabilities?.[route.adapter] : undefined;
  const declared = input.routeCapabilities?.[route.route.id];
  return capabilityOf({
    adapter: route.adapter,
    routeId: route.route.id,
    model,
    ...(facts ? { provider: facts } : {}),
    ...(declared ? { route: declared } : {}),
    ...(input.machineCapabilities ? { machine: input.machineCapabilities } : {}),
  }).capability;
}

/** Делегаты набора, пускающие роль шага: набор шага, реестр, `avoidAdapter`, роли. */
function delegatePool(input: TierInput, listed: readonly AllowedRoute[]): AllowedRoute[] {
  const ids = { taskId: input.taskId, unitId: input.unitId, stepId: input.stepId };
  const pool = listed.filter((r) => registered(input, r) && r.adapter !== input.avoidAdapter);
  return grantFilter(input, pool, ids, label).delegates;
}

/** Отказ судьи `compat` паре делегата (`TierInput.refusedBy`); нет карты или пары — `undefined`. */
const compatRefusal = (input: TierInput, r: AllowedRoute) =>
  input.refusedBy?.[`${r.adapter}@${r.route.id}`];

/**
 * Делегаты, которых судья `compat` не пустит (P199/P230): сеанс на паре не стартовал бы, поэтому
 * кандидат снят до суда `delegate` и выбора — каждое снятие названо.
 */
export function compatSkipsOf(input: TierInput, listed: readonly AllowedRoute[]): string[] {
  if (!input.refusedBy) return [];
  return delegatePool(input, listed).flatMap((r) => {
    const code = compatRefusal(input, r);
    return code ? [`delegate ${label(r)} skipped: compat refuses ${code}`] : [];
  });
}

/** Разжалование делегата обучением (`TierInput.demotedBy`); нет карты или тройки — `undefined`. */
const demotion = (input: TierInput, r: AllowedRoute) => input.demotedBy?.[label(r)];

/**
 * Делегаты, разжалованные обучением для (проект, роль) куска (§3.7, P201): сняты до суда
 * `delegate` и выбора, каждое снятие названо причиной `delegateDemotionOf`. Отказ `compat` уже
 * назван своим снятием — второй раз та же тройка не называется.
 */
export function demotionSkipsOf(input: TierInput, listed: readonly AllowedRoute[]): string[] {
  if (!input.demotedBy) return [];
  return delegatePool(input, listed).flatMap((r) => {
    const why = compatRefusal(input, r) ? undefined : demotion(input, r);
    return why ? [`delegate ${label(r)} skipped: learned demotion — ${why}`] : [];
  });
}

/**
 * Делегаты шага: тот же отбор, что у суда (набор шага, реестр, `avoidAdapter`, роли, `compat`,
 * разжалование обучением).
 */
export function delegateOptionsOf(
  input: TierInput,
  listed: readonly AllowedRoute[],
): DelegateOption[] {
  const usable = delegatePool(input, listed).filter(
    (r) => !compatRefusal(input, r) && !demotion(input, r),
  );
  return usable.map((route) => {
    const model = delegateModel(input, route);
    return {
      route,
      model: model ?? null,
      capability: capabilityOn(input, route, model ?? null),
      unnamed: model === undefined,
    };
  });
}

/** Делегаты для суда `delegate`: метка и класс. */
export function delegateCandidates(options: readonly DelegateOption[]): DelegateCandidate[] {
  return options.map((o) => ({
    label: `${label(o.route)}${o.model ? `=${o.model}` : ''}`,
    capability: o.capability,
  }));
}

/** Маршрут без окна по реестру (`caps.offline`), без реестра — свой на машине (`local`); одно правило на суд и экономию. */
export const offlineOf = (input: TierInput, r: AllowedRoute): boolean => {
  const caps = input.registry?.ofKind(r.route.kind).find((x) => x.id === r.route.id)?.caps;
  return caps ? caps.offline : r.route.kind === 'local';
};

type TierOk = Extract<TierDecision, { ok: true }>;

/**
 * Годный делегат по вердикту: окно делегата (занятый слот, отказ, длинное окно), названная модель,
 * пол класса, платный ключ — каждый пропуск назван, `fallback` — что шаг делает вместо делегата.
 */
function chooseDelegate(
  input: TierInput,
  options: readonly DelegateOption[],
  fallback: string,
): { chosen: DelegateOption | undefined; why: string[] } {
  const floor = (input.delegation as NonNullable<TierInput['delegation']>).floor;
  const why: string[] = [];
  const windows = splitWindows(
    input,
    options.map((o) => o.route),
  );
  const skipped = new Set(windows.skipped.map((s) => s.route));
  const steppedDown = windows.stepDown;
  const busy = new Set(input.busySlots ?? []);
  const usable = options.filter((o) => {
    if (busy.has(o.route.route.id)) {
      why.push(`delegate ${label(o.route)} skipped: local slot busy — ${fallback}`);
      return false;
    }
    if (skipped.has(o.route) || steppedDown.has(o.route)) {
      why.push(`delegate ${label(o.route)} skipped: window held — ${fallback}`);
      return false;
    }
    if (o.unnamed) {
      why.push(`delegate ${label(o.route)} skipped: no model named under ${o.route.modelPattern}`);
      return false;
    }
    if (!meetsFloor(o.capability, floor)) {
      why.push(
        `delegate ${label(o.route)} skipped: capability ${o.capability} below floor ${floor}`,
      );
      return false;
    }
    if (o.route.route.kind === 'api-key' && !input.paidOnRefusal) {
      why.push(`delegate ${label(o.route)} skipped: a paid key is never a saving`);
      return false;
    }
    return true;
  });
  const offline = (o: DelegateOption): number => (offlineOf(input, o.route) ? 0 : 1);
  const chosen = [...usable].sort(
    (a, b) =>
      costRank(a.route) - costRank(b.route) ||
      offline(a) - offline(b) ||
      compareCapability(a.capability, b.capability),
  )[0];
  return { chosen, why };
}

/**
 * Накладка делегата на годный верхний выбор: поля, которые суд `tier` заменяет. Не решение —
 * судья класса `tier` один (`decideTier`, реестр классов P01), он и собирает итог.
 */
export type TierDelegationOverlay = Partial<TierOk>;

/**
 * Выбор делегата по вердикту `delegate` поверх годного верхнего выбора. Нет годного делегата —
 * верхний выбор остаётся, накладка называет почему (и поле `delegation.delegated:false`).
 */
export function delegationOverlay(
  input: TierInput,
  top: TierOk,
  options: readonly DelegateOption[],
  /** Выбор уже сделан (`delegateUnderRefusedTop`): второй проход `chooseDelegate` не нужен. */
  picked?: { chosen: DelegateOption; why: string[] },
): TierDelegationOverlay {
  const verdict = input.delegation;
  if (!verdict) return {};
  const topPick = {
    adapter: top.adapter,
    route: routeLabel(top.route),
    model: top.model,
    effort: top.effort,
  };
  const base: Omit<TierDelegation, 'delegated' | 'route' | 'model' | 'capability'> = {
    verdict: verdict.verdict,
    floor: verdict.floor,
    top: topPick,
  };
  if (verdict.verdict !== 'delegate')
    return {
      delegation: { ...base, delegated: false, route: null, model: null, capability: null },
    };
  const { chosen, why } = picked ?? chooseDelegate(input, options, 'the top pick runs, no wait');
  if (!chosen)
    return {
      reasons: [
        ...top.reasons,
        ...why,
        'delegate verdict kept on the top pick: no usable delegate',
      ],
      delegation: { ...base, delegated: false, route: null, model: null, capability: null },
    };
  const route = chosen.route;
  const ladder = input.ladders?.[route.adapter];
  return {
    adapter: route.adapter,
    route: route.route,
    modelPattern: route.modelPattern,
    model: chosen.model,
    effort: null,
    sources: { adapter: 'delegate', model: 'delegate', effort: 'delegate' },
    applied: 'ceiling',
    warnings: [],
    escalation: null,
    promotion: null,
    // Понижение, ступень ниже по окну и пол плана — дело верхнего выбора D: делегату модель D не
    // понижали и не поднимали, строка журнала их не несёт (F-158, F-79); окно маршрута делегата не
    // судится как «ступень ниже уже назначена».
    lowering: undefined,
    stepDown: undefined,
    planFloor: undefined,
    learnedKey: top.learnedKey
      ? { ...top.learnedKey, adapter: route.adapter, route: route.route.id, model: chosen.model }
      : null,
    alternatives: [],
    reasons: [
      ...top.reasons,
      ...why,
      `delegated to ${label(route)} model ${chosen.model ?? 'cli default'}: capability ${chosen.capability} ≥ floor ${verdict.floor} (top pick ${topPick.adapter}/${topPick.route}/${topPick.model ?? 'cli default'})`,
    ],
    numbers: {
      ...top.numbers,
      // Ранги — модели делегата на лестнице его CLI (вне лестницы — -1), а не верхнего выбора D.
      modelRank: modelRank(ladder, chosen.model) ?? -1,
      effortRank: -1,
      authorRank: modelRank(ladder, input.author?.model ?? null) ?? -1,
      warnings: 0,
      delegated: 1,
      offline: offlineOf(input, route) ? 1 : 0,
    },
    delegation: {
      ...base,
      delegated: true,
      route: label(route),
      model: chosen.model,
      capability: chosen.capability,
    },
  };
}

type TierRefused = Extract<TierDecision, { ok: false }>;

/**
 * Окно D отказало шагу с вердиктом `delegate` (этап 18, §3.0 п. 6): делегат судится как всегда, под
 * своим окном, а верхний выбор — плановый `planned` (тот же суд без окон). Делегат годен — накладка
 * на плановый выбор (окно D названо и в `skipped`); нет — причины, почему делегат не взят (шаг ждёт
 * D, как требует P169). Не решение: итог собирает судья класса `tier` (`decideTier`, P01).
 */
export function delegateUnderRefusedTop(
  input: TierInput,
  refused: TierRefused,
  planned: TierOk,
  options: readonly DelegateOption[],
): { overlay: TierDelegationOverlay } | { why: string[] } {
  const { chosen, why } = chooseDelegate(input, options, 'the step waits for the top pick');
  if (!chosen)
    return { why: [...why, 'delegate verdict waits for the top pick: no usable delegate'] };
  // Пропуски других делегатов (`why`) входят в причины накладки: решение называет, кого не взяли.
  const overlay = delegationOverlay(input, planned, options, { chosen, why });
  const held = refused.skipped.map(
    (s) =>
      `top pick route ${label(s.route)} window ${s.verdict}: a delegated step runs on its delegate under the delegate's own window`,
  );
  return {
    overlay: {
      ...overlay,
      reasons: [...held, ...(overlay.reasons ?? [])],
      skipped: refused.skipped,
      numbers: { ...overlay.numbers, skipped: refused.skipped.length },
      started: input.started === true,
    },
  };
}
