import {
  CAPABILITY_CLASSES,
  DELEGATION_DIFFICULTIES,
  type CapabilityClass,
  type DelegationDifficulty,
} from '@agentdeck/contracts/core/capability';
import type { FirstPassSample, LearnedKey, SampleArm } from '@agentdeck/contracts/core/economy';
import type { JournalLine } from '@agentdeck/contracts/core/journal';
import {
  RISK_TIERS,
  WORK_KINDS,
  type RiskTier,
  type WorkKind,
} from '@agentdeck/contracts/core/risk';
import { TASK_CLASSES, type TaskClass } from '@agentdeck/contracts/core/scenario';
import { p95 } from '../../lib/stats.ts';
import { budgetTokens, quantile } from '../cost.ts';
import { defaultRoleOf } from '../tier-ladder.ts';
import {
  TOOL_P95_MIN_SAMPLES,
  type JournalSamples,
  type LearnOptions,
  type LearnedReset,
  type LearnedStats,
  type LearnedTable,
  type StepSample,
  type TaskSample,
} from './learned.types.ts';

/**
 * Выученное из законченных журналов задач (03 §Economy; смысл панельного `lowered-journal`:
 * понижённый прогон, его исход и расход). Ключ — проект × вид шага × переходник × маршрут ×
 * модель. Шаг под правкой человека (`override.set` на задачу, его единицу или его самого, или
 * решение `tier` с `learning: override`) в учёбу не идёт: он меряет чужой выбор. Журнал без
 * `task.ended` не учит — его шаги ещё не кончились.
 */

/** Ключ строки (этап 11, P140: роль входит; нет роли — роль вида шага, как у строк v2). */
export const keyOf = (k: LearnedKey): string =>
  [
    k.project,
    k.stepKind,
    k.adapter,
    k.route,
    k.model ?? '',
    k.role ?? defaultRoleOf(k.stepKind) ?? '',
  ].join('|');
export const kindKeyOf = (k: Pick<LearnedKey, 'project' | 'stepKind'>): string =>
  `${k.project}|${k.stepKind}`;
/** Роль ключа так же, как её берёт `keyOf`: своя, иначе роль вида шага. */
export const roleOfKey = (k: LearnedKey): NonNullable<LearnedKey['role']> | null =>
  k.role ?? defaultRoleOf(k.stepKind) ?? null;

interface StepAcc {
  unitId: string;
  stepKind: string;
  /** Шаг сценария в единице (`<unitId>|<stepDefId>`): попытки одного шага. */
  def: string;
  /**
   * Первая судимая попытка шага сценария в единице (`round` и повторы после красной — не первые;
   * попытка, кончившаяся не по вине ступени, первой не считается — первой станет следующая).
   */
  first: boolean;
  /** Красная проверка после заявления (`checked-red`): первый проход не засчитан. */
  red: boolean;
  startedAt: number;
  endedAt: number | null;
  outcome: StepSample['outcome'] | null;
  /** Причина конца шага (`step.ended.reason`): по ней видно, судит ли конец ступень. */
  endReason: string;
  key: Omit<LearnedKey, 'project' | 'stepKind'> | null;
  lowered: boolean;
  override: boolean;
  sessions: Set<string>;
  /** Модель, отданная дорогой первому сеансу шага (нет — спрошенная), и версия CLI того сеанса. */
  served: string | null;
  cliVersion: string | null;
}

type Usage = JournalLine<'turn.usage'>['data'];

/**
 * Ступень риска и вид работы куска — ключ понижения (ref Q5). Пишет их суд `tier` в тело своей
 * строки (`risk: {tier, workKind}`, ref B3); строки без него — журналы до этого — пробы без риска.
 */
interface UnitRisk {
  tier: RiskTier;
  workKind: WorkKind;
}

/** Что строка `tier` шага (по конверту `stepId`) даёт обучению: ступень и ключ базового выбора. */
interface StepTier {
  model: string | null;
  effort: string | null;
  learnedKey: LearnedKey | null;
  /** Этап 18: как уровень обошёлся со ступенью (`lowered` — рука понижения). */
  applied: string | null;
  /** Этап 18 (§3.12): шаг отдан делегату — проба в кольцо D не идёт. */
  delegated: boolean;
  /** Класс модели шага, записанный судом (`capability`); нет — выводится при сборке таблицы. */
  capability: CapabilityClass | null;
  /** Риск в теле строки `tier` (`risk: {tier, workKind}`), если суд его записал. */
  risk: UnitRisk | null;
}

const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);

const isCapabilityClass = (v: unknown): v is CapabilityClass =>
  CAPABILITY_CLASSES.some((c) => c === v);
const isDifficulty = (v: unknown): v is DelegationDifficulty =>
  DELEGATION_DIFFICULTIES.some((d) => d === v);

/** Риск из объекта `{tier, workKind}` закрытых списков; иное — `null`. */
function riskOf(v: unknown): UnitRisk | null {
  const o = (v ?? {}) as { tier?: unknown; workKind?: unknown };
  const tier = RISK_TIERS.find((t) => t === o.tier);
  const workKind = WORK_KINDS.find((k) => k === o.workKind);
  return tier && workKind ? { tier, workKind } : null;
}

function stepTierOf(out: unknown): StepTier {
  const o = (out ?? {}) as {
    model?: unknown;
    effort?: unknown;
    learnedKey?: unknown;
    applied?: unknown;
    delegated?: unknown;
    capability?: unknown;
    risk?: unknown;
  };
  const k = o.learnedKey as Partial<LearnedKey> | null | undefined;
  const learnedKey =
    k &&
    typeof k.project === 'string' &&
    typeof k.stepKind === 'string' &&
    typeof k.adapter === 'string' &&
    typeof k.route === 'string'
      ? (k as LearnedKey)
      : null;
  return {
    model: str(o.model),
    effort: str(o.effort),
    learnedKey,
    applied: str(o.applied),
    delegated: o.delegated === true,
    capability: isCapabilityClass(o.capability) ? o.capability : null,
    risk: riskOf(o.risk),
  };
}

const isClass = (v: unknown): v is TaskClass => TASK_CLASSES.some((c) => c === v);

/**
 * Растяжка (ref Q3, F4): шаг, кончившийся причиной `tripwire` / `tripwire: <что>` (пишет её
 * судья растяжки пониженного шага), — катастрофа: ключ понижения замерзает до сброса человеком.
 */
export const TRIPWIRE_REASON = 'tripwire';
const tripwireOf = (reason: string): string | null =>
  reason === TRIPWIRE_REASON || reason.startsWith(`${TRIPWIRE_REASON}: `) ? reason : null;

/**
 * Концы шага, которые не судят ступень (P140: проба первого прохода меряет модель на ступени):
 * остановка человеком или наблюдателем (`stopped: <сигнал>`), отказ дороги открыть сеанс
 * (`no-outcome: session refused …`; `no-route: session refused …` — маршрут отказал
 * `route_unavailable`, сбой среды). Такой шаг пробы не даёт вовсе — ни провала, ни прохода.
 * `superseded: red, round N` сюда НЕ входит: это красный вердикт проверки (`reenter-step`) —
 * настоящий провал первого прохода. Префиксы — `END_REASON` дирижёра (часть экономики его не
 * импортирует; совпадение держит тест обучения, который строит причины из `END_REASON`).
 */
const NOT_THE_RUNGS = [
  /^stopped: /,
  /^no-outcome: session refused /,
  /^no-route: session refused /,
];
const notTheRungs = (reason: string): boolean => NOT_THE_RUNGS.some((re) => re.test(reason));

/** Что дорога пишет в `session.started.cliVersion`, когда версии нет (`session-road/road.ts`). */
const NOT_A_VERSION: ReadonlySet<string> = new Set(['not-probed', 'unread', '']);

const data = <K extends JournalLine['kind']>(l: JournalLine, _k: K) => (l as JournalLine<K>).data;

/** Строка правки журнала с её порядковым номером: последняя строка уровня и поля решает (`overrideFor`). */
type OverrideRow = JournalLine<'override.set'>['data'] & { seq: number };

function overridden(
  rows: readonly OverrideRow[],
  taskId: string,
  stepId: string,
  unitId: string,
): boolean {
  // `defaultAdapter` называет провайдера по умолчанию и ничего не закрепляет (его пишет каждый запуск
  // из чата панели): выбор модели и маршрута остаётся за ядром, шаг в учёбу идёт.
  // Последняя строка уровня и поля со значением `null` снимает закрепление, как у суда `tier`
  // (`overrideFor`): сброшенная правка шаг из учёбы не выбрасывает.
  const last = new Map<string, OverrideRow>();
  for (const r of rows) {
    if (r.field === 'defaultAdapter') continue;
    if (
      !(
        (r.scope === 'task' && r.scopeId === taskId) ||
        (r.scope === 'unit' && r.scopeId === unitId) ||
        (r.scope === 'step' && r.scopeId === stepId)
      )
    )
      continue;
    const id = `${r.scope}\u0000${r.field}`;
    const prev = last.get(id);
    if (!prev || r.seq > prev.seq) last.set(id, r);
  }
  return [...last.values()].some((r) => r.value !== null);
}

/** Образцы одного журнала; `null` — задача не закончена. */
export function samplesOfJournal(
  taskId: string,
  lines: readonly JournalLine[],
): JournalSamples | null {
  const ended = lines.find((l) => l.kind === 'task.ended');
  if (!ended) return null;
  const units = new Map<string, string>();
  const steps = new Map<string, StepAcc>();
  const sessionStep = new Map<string, string>();
  const lastTier = new Map<string, { applied?: unknown; learning?: unknown }>();
  const overrides: OverrideRow[] = [];
  const usage = new Map<string, Usage>();
  const jumps: { at: number; ms: number }[] = [];
  const toolMs: Record<string, number[]> = {};
  /** Начало сеанса шага (не чата) и его законченные отрезки — длительность считается после сна. */
  const sessionAt = new Map<string, number>();
  const sessionSpans: { start: number; end: number }[] = [];
  let scenarioId: string | null = null;
  // Этап 11: строка `tier` по шагу, класс задачи.
  const tierOfStep = new Map<string, StepTier>();
  let taskClass: TaskClass | null = null;
  // Этап 18: трудность куска по суду `delegate` (строка по шагу, до строки `tier`).
  const difficultyOfStep = new Map<string, DelegationDifficulty>();
  for (const l of lines) {
    switch (l.kind) {
      case 'tool.event': {
        // Длительность вызова по классу действия — в активном времени (её так пишет кран W).
        const d = data(l, 'tool.event');
        // Строка отказа CLI — не вызов: длительности у неё нет.
        if (!d.denied) (toolMs[d.effectClass] ??= []).push(d.ms);
        break;
      }
      case 'task.created': {
        const d = data(l, 'task.created');
        scenarioId = d.scenario?.id ?? null;
        taskClass = d.lead?.class ?? taskClass;
        break;
      }
      case 'unit.created': {
        const d = data(l, 'unit.created');
        units.set(d.unitId, d.repoKey);
        break;
      }
      case 'override.set':
        overrides.push({ ...data(l, 'override.set'), seq: l.seq });
        break;
      case 'decision': {
        const d = data(l, 'decision');
        if (d.class === 'tier' && l.unitId)
          lastTier.set(l.unitId, (d.output ?? {}) as { applied?: unknown; learning?: unknown });
        if (d.class === 'tier' && l.stepId) tierOfStep.set(l.stepId, stepTierOf(d.output));
        const cls = (d.output as { class?: unknown } | null)?.class;
        if (d.class === 'classify' && isClass(cls)) taskClass = cls;
        const difficulty = (d.output as { difficulty?: unknown } | null)?.difficulty;
        if (d.class === 'delegate' && l.stepId && isDifficulty(difficulty))
          difficultyOfStep.set(l.stepId, difficulty);
        break;
      }
      case 'step.transition': {
        const d = data(l, 'step.transition');
        const s = steps.get(d.stepId);
        if (s && d.event === 'checked-red') s.red = true;
        break;
      }
      case 'step.started': {
        const d = data(l, 'step.started');
        steps.set(d.stepId, {
          def: `${d.unitId}|${d.stepDefId}`,
          first: false,
          red: false,
          unitId: d.unitId,
          stepKind: d.stepKind,
          startedAt: l.at,
          endedAt: null,
          outcome: null,
          endReason: '',
          key: null,
          lowered: false,
          override: false,
          sessions: new Set(),
          served: null,
          cliVersion: null,
        });
        break;
      }
      case 'session.started': {
        const d = data(l, 'session.started');
        const s = steps.get(d.stepId);
        if (!s) break;
        // Чат — интерактивная строка вне счёта мест (P141): место распределителя не держит.
        if (s.stepKind !== 'chat') sessionAt.set(d.sessionId, l.at);
        sessionStep.set(d.sessionId, d.stepId);
        s.sessions.add(d.sessionId);
        if (s.key) break;
        // Первый сеанс шага задаёт ключ: смена маршрута внутри шага — подмена, а не другой шаг.
        s.key = { adapter: d.adapter, route: d.route.id, model: d.modelServed ?? d.modelAsked };
        s.served = d.modelServed ?? d.modelAsked;
        // Заглушки дороги (`not-probed`, `unread`, пусто) — не версия: иначе первый прочитанный
        // номер сбросил бы счёт понижения как «другая версия».
        s.cliVersion = NOT_A_VERSION.has(d.cliVersion) ? null : d.cliVersion;
        const tier = lastTier.get(s.unitId);
        s.lowered = tier?.applied === 'lowered';
        s.override = tier?.learning === 'override';
        break;
      }
      case 'turn.usage': {
        const d = data(l, 'turn.usage');
        // Повтор по messageId ЗАМЕНЯЕТ прежнюю строку (сборка хода по частям), не прибавляется.
        usage.set(`${d.sessionId}|${d.messageId}`, d);
        break;
      }
      case 'step.ended': {
        const d = data(l, 'step.ended');
        const s = steps.get(d.stepId);
        if (s) {
          s.endedAt = l.at;
          s.outcome = d.outcome;
          s.endReason = d.reason;
        }
        break;
      }
      case 'session.transition': {
        // Законченный сеанс — выход живого процесса; не стартовавший (выход из `starting`) и
        // потерянный (`host-dead`) длительности держания места не дают.
        const d = data(l, 'session.transition');
        const start = sessionAt.get(d.sessionId);
        if (start === undefined || d.event !== 'exited' || d.from === 'starting') break;
        sessionSpans.push({ start, end: l.at });
        sessionAt.delete(d.sessionId);
        break;
      }
      case 'clock.jump':
        jumps.push({ at: l.at, ms: data(l, 'clock.jump').suspendedMs });
        break;
      default:
    }
  }
  const tokens = new Map<string, number>();
  const turns = new Map<string, number>();
  for (const u of usage.values()) {
    const stepId = sessionStep.get(u.sessionId) ?? sessionStep.get(u.parentSessionId ?? '');
    if (!stepId) continue;
    tokens.set(stepId, (tokens.get(stepId) ?? 0) + budgetTokens(u));
    if (!u.remainder && !u.subagent) turns.set(stepId, (turns.get(stepId) ?? 0) + 1);
  }
  // Первая попытка — по порядку начала; конец не по вине ступени первую попытку не занимает.
  const judged = new Set<string>();
  // Этап 18: шаг сценария, который после засчитанной первой попытки пошёл ещё раз (раунд ревью с
  // блокирующей находкой), — переделка: понижение считает её пойманным провалом (ref Q5).
  const reworked = new Set<string>();
  for (const s of steps.values()) {
    // Пропущенный шаг ступень не судит и попыткой не считается: ни первой, ни повтором.
    const attempt = !notTheRungs(s.endReason) && s.outcome !== 'skipped';
    // Переделка — следующий ЗАСЧИТАННЫЙ шаг того же шага сценария: остановленный, пропущенный и
    // не законченный к концу задачи шаг (исхода нет) повтором не считается.
    if (judged.has(s.def) && attempt && s.outcome !== null) reworked.add(s.def);
    s.first = attempt && !judged.has(s.def);
    if (s.first) judged.add(s.def);
  }
  const out: StepSample[] = [];
  let taskTokens = 0;
  let taskMs = 0;
  for (const [stepId, s] of steps) {
    const project = units.get(s.unitId);
    if (s.endedAt === null || s.outcome === null || !project) continue;
    const slept = jumps
      .filter((j) => j.at > s.startedAt && j.at <= (s.endedAt as number))
      .reduce((sum, j) => sum + j.ms, 0);
    const activeMs = Math.max(0, s.endedAt - s.startedAt - slept);
    taskTokens += tokens.get(stepId) ?? 0;
    taskMs += activeMs;
    if (!s.key || s.override || overridden(overrides, taskId, stepId, s.unitId)) continue;
    const tier = tierOfStep.get(stepId);
    // Ключ — ключ базового выбора суда `tier` (до подъёмов: пробы копятся там, где их читают).
    // Строки без `learnedKey` пишут только журналы до этапа 11 — у их единиц роли куска нет,
    // поэтому ключ первого сеанса берёт роль вида шага (как строки v2). Роль куска сюда не
    // доходит: этап 11 пишет её в `learnedKey` каждой строки `tier` шага с единицей.
    const role = defaultRoleOf(s.stepKind);
    const key: LearnedKey = tier?.learnedKey ?? {
      project,
      stepKind: s.stepKind,
      ...s.key,
      ...(role ? { role } : {}),
    };
    // Рука пробы (этап 18, P223): строка `tier` самого шага сильнее строки единицы на старте сеанса.
    const lowered = tier?.applied !== undefined ? tier.applied === 'lowered' : s.lowered;
    const arm: SampleArm = tier?.delegated ? 'delegated' : lowered ? 'lowered' : 'ceiling';
    const catastrophic = tripwireOf(s.endReason);
    const passed = s.outcome === 'done' && !s.red && catastrophic === null;
    const risk = tier?.risk ?? null;
    const difficulty = difficultyOfStep.get(stepId);
    out.push({
      key,
      tokens: tokens.get(stepId) ?? 0,
      activeMs,
      turns: turns.get(stepId) ?? 0,
      outcome: s.outcome,
      lowered,
      firstPass:
        s.first && s.outcome !== 'skipped'
          ? {
              sampleId: stepId,
              at: s.startedAt,
              passed,
              rung: `${tier?.model ?? s.key.model ?? 'cli default'}·${tier?.effort ?? 'cli default'}`,
              class: taskClass,
              arm,
              ...(tier?.capability
                ? { capability: tier.capability, capabilityBasis: 'recorded' as const }
                : {}),
              ...(difficulty ? { difficulty } : {}),
              ...(risk ? { workKind: risk.workKind, riskTier: risk.tier } : {}),
              ...(s.served !== null ? { served: s.served } : {}),
              ...(s.cliVersion !== null ? { cliVersion: s.cliVersion } : {}),
              ...(passed && reworked.has(s.def) ? { reworked: true } : {}),
              ...(catastrophic !== null ? { catastrophic } : {}),
            }
          : null,
    });
  }
  const task: TaskSample = {
    taskId,
    projects: [...new Set(units.values())].sort(),
    scenarioId,
    tokens: taskTokens,
    activeMs: taskMs,
    outcome: data(ended, 'task.ended').outcome,
  };
  const sessionMs = sessionSpans.map(({ start, end }) => {
    const slept = jumps
      .filter((j) => j.at > start && j.at <= end)
      .reduce((sum, j) => sum + j.ms, 0);
    return Math.max(0, end - start - slept);
  });
  return { steps: out, task, toolMs, sessionMs };
}

/** Медиана законченного сеанса по всем журналам; вклад без `sessionMs` (старый кэш) — без образцов. */
function sessionsOf(journals: readonly JournalSamples[]): NonNullable<LearnedTable['sessions']> {
  const all = journals.flatMap((j) => j.sessionMs ?? []);
  return { medianMs: quantile(all, 0.5), samples: all.length };
}

/** p95 вызова по классу действия поверх всех журналов; класс с малым числом образцов не выучен. */
function toolP95Of(journals: readonly JournalSamples[]): Record<string, number> {
  const by = new Map<string, number[]>();
  for (const j of journals)
    for (const [cls, ms] of Object.entries(j.toolMs)) by.set(cls, [...(by.get(cls) ?? []), ...ms]);
  const out: Record<string, number> = {};
  for (const [cls, ms] of by) {
    if (ms.length < TOOL_P95_MIN_SAMPLES) continue;
    const value = p95(ms);
    if (value !== null) out[cls] = value;
  }
  return out;
}

function statsOf(samples: readonly StepSample[]): LearnedStats {
  const ran = samples.filter((s) => s.outcome !== 'skipped');
  const ord = (xs: number[]) => quantile(xs, 0.9) ?? 0;
  return {
    runs: ran.length,
    failures: ran.filter((s) => s.outcome === 'failed').length,
    loweredFailures: ran.filter((s) => s.lowered && s.outcome === 'failed').length,
    p90Tokens: ord(ran.map((s) => s.tokens)),
    p90Minutes: ord(ran.map((s) => s.activeMs / 60_000)),
    medianTurns:
      quantile(
        ran.map((s) => s.turns),
        0.5,
      ) ?? 0,
  };
}

/**
 * Проба таблицы из пробы вклада (копия — вклад кэша не меняется): рука по `lowered` шага, если
 * вклад её не нёс; класс без записи — из нынешней таблицы классов по модели, что пробу дала
 * (для пониженной — ступень ниже, не модель ключа), с пометкой `inferred` (P201).
 */
function tableSample(s: StepSample, fp: FirstPassSample, options: LearnOptions): FirstPassSample {
  const arm: SampleArm = fp.arm ?? (s.lowered ? 'lowered' : 'ceiling');
  if (fp.capability || !options.capabilityOf) return { ...fp, arm };
  const inferred = options.capabilityOf(
    s.key.adapter,
    s.key.route,
    fp.served ?? s.key.model,
    s.key.project,
  );
  return inferred === 'unknown'
    ? { ...fp, arm }
    : { ...fp, arm, capability: inferred, capabilityBasis: 'inferred' };
}

/** Пробы первого прохода по ключу, по времени; пробы до сброса ключа человеком не входят. */
function firstPassOf(
  journals: readonly JournalSamples[],
  resets: Readonly<Record<string, LearnedReset>>,
  options: LearnOptions,
): { by: Record<string, FirstPassSample[]>; keys: Record<string, LearnedKey> } {
  const by: Record<string, FirstPassSample[]> = {};
  const keys: Record<string, LearnedKey> = {};
  for (const j of journals)
    for (const s of j.steps) {
      if (!s.firstPass) continue;
      const key = keyOf(s.key);
      const reset = resets[key];
      if (reset && s.firstPass.at < reset.at) continue;
      (by[key] ??= []).push(tableSample(s, s.firstPass, options));
      keys[key] ??= { ...s.key };
    }
  for (const samples of Object.values(by)) samples.sort((a, b) => a.at - b.at);
  return { by, keys };
}

export function learnFrom(
  journals: readonly JournalSamples[],
  skipped = 0,
  resets: Readonly<Record<string, LearnedReset>> = {},
  options: LearnOptions = {},
): LearnedTable {
  const firstPass = firstPassOf(journals, resets, options);
  const group = (key: (s: StepSample) => string): Record<string, LearnedStats> => {
    const by = new Map<string, StepSample[]>();
    for (const j of journals)
      for (const s of j.steps) by.set(key(s), [...(by.get(key(s)) ?? []), s]);
    return Object.fromEntries([...by].map(([k, v]) => [k, statsOf(v)]));
  };
  return {
    byKey: group((s) => keyOf(s.key)),
    byKind: group((s) => kindKeyOf(s.key)),
    tasks: journals.map((j) => j.task),
    skipped,
    toolMsP95: toolP95Of(journals),
    sessions: sessionsOf(journals),
    firstPass: firstPass.by,
    firstPassKeys: firstPass.keys,
    resets: { ...resets },
  };
}

export function learnedFor(table: LearnedTable, key: LearnedKey): LearnedStats | null {
  return table.byKey[keyOf(key)] ?? null;
}
