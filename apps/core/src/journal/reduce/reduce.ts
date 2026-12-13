import type { JournalLine } from '@agentdeck/contracts/core/journal';
import {
  ASK_MACHINE,
  CHECK_MACHINE,
  nextState,
  PUBLISH_MACHINE,
  SESSION_MACHINE,
  STEP_MACHINE,
  TASK_MACHINE,
  UNIT_MACHINE,
  type MachineDef,
} from '@agentdeck/contracts/core/states';
import { TASK_CLASSES, type ScenarioRef, type TaskClass } from '@agentdeck/contracts/core/scenario';
import { commandBodyHash } from '../command-body.ts';
import {
  REDUCER_VERSION,
  isWorking,
  type AskRecord,
  type StepRecord,
  type TaskFoldState,
} from './reduce.types.ts';
import { reduceStage4 } from './stage4.ts';
import { initialStage5, recordBudget, reduceStage5 } from './stage5.ts';
import { initialPublish, reducePublish } from './publish.ts';
import { reduceStage12 } from './stage12.ts';
import { reduceStage18 } from './stage18.ts';
import { own } from '../../lib/own.ts';

/**
 * `reduce(state, event)` — чистая свёртка журнала (01 §State). Зовут её только `resume()` и вид
 * для чтения (P11; правило depcruise `core-reduce-only-via-resume`). Переход машины применяется,
 * только если `from` совпал с текущим и таблица `core/states.ts` даёт `to`; иначе событие
 * остаётся в журнале и уходит в `anomalies` — свёртка не придумывает состояний.
 */

export function initialState(taskId: string): TaskFoldState {
  return {
    reducer: REDUCER_VERSION,
    taskId,
    seq: 0,
    lastAt: null,
    created: null,
    task: TASK_MACHINE.initial,
    ended: null,
    units: {},
    steps: {},
    sessions: {},
    checks: {},
    asks: {},
    publish: {},
    actions: {},
    commands: {},
    resources: {},
    lease: { leaseId: null, takeovers: 0 },
    counters: { masked: 0, repairedBytes: 0, errors: 0, clockJumps: 0 },
    work: { activeMs: 0, lastMono: null, lastBootId: null },
    anomalies: [],
    layerHashes: {},
    scenario: null,
    requirements: {},
    extractionReview: null,
    splits: {},
    overrides: [],
    deliveries: {},
    grants: [],
    report: null,
    pause: null,
    hintDecisions: {},
    observerParks: {},
    ...initialStage5(),
    ...initialPublish(),
  };
}

function applyTransition<S extends string, E extends string>(
  machine: MachineDef<S, E>,
  current: S | undefined,
  data: { event: E; from: S; to: S },
): { ok: true; to: S } | { ok: false; reason: string } {
  if (current === undefined) return { ok: false, reason: `${machine.name}: unknown entity` };
  if (current !== data.from)
    return { ok: false, reason: `${machine.name}: from ${data.from} but state is ${current}` };
  const next = nextState(machine, current, data.event);
  if (!next.ok)
    return { ok: false, reason: `${machine.name}: ${data.event} rejected in ${current}` };
  if (next.to !== data.to)
    return {
      ok: false,
      reason: `${machine.name}: ${data.event} leads to ${next.to}, not ${data.to}`,
    };
  return next;
}

function accrueWork(state: TaskFoldState, line: JournalLine): TaskFoldState['work'] {
  const { work } = state;
  let activeMs = work.activeMs;
  if (work.lastBootId === line.bootId && work.lastMono !== null && isWorking(state)) {
    let delta = line.mono - work.lastMono;
    if (line.kind === 'clock.jump') {
      const jump = line.data as JournalLine<'clock.jump'>['data'];
      delta -= jump.suspendedMs;
    }
    activeMs += Math.max(0, delta);
  }
  return { activeMs, lastMono: line.mono, lastBootId: line.bootId };
}

export function reduce(state: TaskFoldState, line: JournalLine): TaskFoldState {
  const base = reduceBase(state, line);
  // Публикация (этап 6) — после основной свёртки той же строки: ей нужны действие и команда,
  // которые основная уже записала (`action.started`, `command.applied`).
  return reducePublish(base, line, (reason) => ({
    ...base,
    anomalies: [...base.anomalies, { seq: line.seq, reason }].slice(-50),
  }));
}

function reduceBase(state: TaskFoldState, line: JournalLine): TaskFoldState {
  const next: TaskFoldState = {
    ...state,
    seq: line.seq,
    lastAt: line.at,
    work: accrueWork(state, line),
    counters: { ...state.counters, masked: state.counters.masked + (line.masked ?? 0) },
  };
  const anomaly = (reason: string): TaskFoldState => ({
    ...next,
    anomalies: [...next.anomalies, { seq: line.seq, reason }].slice(-50),
  });
  // Второе рождение той же сущности не сбрасывает запись: иначе выполненное действие снова
  // `started`, решённая команда снова `received` (ревью core-s2 F-52).
  const twice = (what: string, id: string): TaskFoldState => anomaly(`${what} ${id} created twice`);

  switch (line.kind) {
    case 'task.created': {
      if (next.created !== null) return anomaly('task.created twice');
      const created = (line as JournalLine<'task.created'>).data;
      const scenario = { ref: created.scenario, pending: null, rejected: 0 };
      return { ...next, created, scenario };
    }
    case 'task.transition': {
      const data = (line as JournalLine<'task.transition'>).data;
      const result = applyTransition(TASK_MACHINE, next.task, data);
      if (!result.ok) return anomaly(result.reason);
      const moved = { ...next, task: result.to, pause: pauseAfter(next, line, data.event) };
      // Ожидание окна на оценке — флаг, не состояние: ставит `window-wait`, снимает любой другой переход.
      const held = data.event === 'window-wait' && result.to === 'estimating';
      if (held) return { ...moved, estimateWindow: true };
      if (moved.estimateWindow === undefined) return moved;
      const { estimateWindow: _left, ...rest } = moved;
      return rest;
    }
    case 'task.ended':
      return { ...next, ended: (line as JournalLine<'task.ended'>).data.outcome };
    case 'unit.created': {
      const data = (line as JournalLine<'unit.created'>).data;
      if (own(next.units, data.unitId)) return twice('unit', data.unitId);
      const { unitId: _id, ...facts } = data;
      const unit = { state: UNIT_MACHINE.initial, ...facts, createdSeq: line.seq };
      // Единица деления — и в его списке: потребителям не выводить состав из всех единиц заново.
      const split = data.splitId === null ? undefined : own(next.splits, data.splitId);
      const splits = split
        ? { ...next.splits, [data.splitId!]: { ...split, units: [...split.units, data.unitId] } }
        : next.splits;
      return { ...next, splits, units: { ...next.units, [data.unitId]: unit } };
    }
    case 'unit.transition': {
      const data = (line as JournalLine<'unit.transition'>).data;
      const unit = own(next.units, data.unitId);
      const result = applyTransition(UNIT_MACHINE, unit?.state, data);
      if (!result.ok || !unit) return anomaly(result.ok ? 'unit missing' : result.reason);
      return { ...next, units: { ...next.units, [data.unitId]: { ...unit, state: result.to } } };
    }
    case 'unit.owned': {
      const data = (line as JournalLine<'unit.owned'>).data;
      const unit = own(next.units, data.unitId);
      if (!unit) return anomaly('unit missing');
      const known = new Set([...unit.ownedPaths, ...(unit.handedOver ?? []).map((h) => h.path)]);
      const added = data.paths
        .filter((path, i) => !known.has(path) && data.paths.indexOf(path) === i)
        .map((path) => ({ path, from: [...data.from], seq: line.seq }));
      if (added.length === 0) return next;
      const handedOver = [...(unit.handedOver ?? []), ...added];
      return { ...next, units: { ...next.units, [data.unitId]: { ...unit, handedOver } } };
    }
    case 'step.started': {
      const data = (line as JournalLine<'step.started'>).data;
      if (own(next.steps, data.stepId)) return twice('step', data.stepId);
      const step: StepRecord = {
        state: STEP_MACHINE.initial,
        unitId: data.unitId,
        stepKind: data.stepKind,
        stepDefId: data.stepDefId,
        round: data.round,
        startedSeq: line.seq,
        budgetMs: data.budgetMs,
        workAtStart: next.work.activeMs,
        extensions: 0,
        reminders: 0,
        remindedTurns: [],
        stops: [],
      };
      return {
        ...next,
        steps: { ...next.steps, [data.stepId]: step },
        scenario: scenarioAtStep(next.scenario, data.scenario),
      };
    }
    case 'step.transition': {
      const data = (line as JournalLine<'step.transition'>).data;
      const step = own(next.steps, data.stepId);
      const result = applyTransition(STEP_MACHINE, step?.state, data);
      if (!result.ok || !step) return anomaly(result.ok ? 'step missing' : result.reason);
      // Красное после заявления (G14): шаг ждёт повтора следующим кругом — это помнит свёртка.
      const red = data.event === 'checked-red' ? { red: { seq: line.seq } } : {};
      const moved = { ...step, state: result.to, ...red };
      return { ...next, steps: { ...next.steps, [data.stepId]: moved } };
    }
    case 'step.claimed': {
      // Заявление `step_done` само переводит шаг в проверку: отдельной строки перехода нет.
      const data = (line as JournalLine<'step.claimed'>).data;
      const step = own(next.steps, data.stepId);
      if (!step) return anomaly('step.claimed: step missing');
      if (data.claim.stepId !== data.stepId)
        return anomaly('step.claimed: claim names another step');
      const moved = nextState(STEP_MACHINE, step.state, 'check');
      if (!moved.ok) return anomaly(`step.claimed: check rejected in ${step.state}`);
      const claimed = { ...step, state: moved.to, claim: { seq: line.seq, call: data.claim } };
      return { ...next, steps: { ...next.steps, [data.stepId]: claimed } };
    }
    case 'session.started': {
      const d = (line as JournalLine<'session.started'>).data;
      if (own(next.sessions, d.sessionId)) return twice('session', d.sessionId);
      const session = {
        state: SESSION_MACHINE.initial,
        stepId: d.stepId,
        adapter: d.adapter,
        route: d.route,
        modelAsked: d.modelAsked,
        modelServed: d.modelServed,
        hostPid: d.hostPid,
        hostStart: d.hostStart,
        cliPid: d.cliPid,
        cliStart: d.cliStart,
        hints: [],
        parkAsked: null,
      };
      const sessions = { ...next.sessions, [d.sessionId]: session };
      if (!own(next.observerParks, d.stepId)) return { ...next, sessions };
      const { [d.stepId]: _parked, ...observerParks } = next.observerParks;
      return { ...next, sessions, observerParks };
    }
    case 'layer.changed': {
      // Ключ — CLI сеанса строки: хеш описи у каждого CLI свой (свои файлы слоя).
      const session = line.sessionId ? own(next.sessions, line.sessionId) : undefined;
      if (!session) return anomaly(`layer.changed: no session ${line.sessionId ?? '-'}`);
      const { userLayerHash } = (line as JournalLine<'layer.changed'>).data;
      return { ...next, layerHashes: { ...next.layerHashes, [session.adapter]: userLayerHash } };
    }
    case 'session.transition': {
      const data = (line as JournalLine<'session.transition'>).data;
      const session = own(next.sessions, data.sessionId);
      const result = applyTransition(SESSION_MACHINE, session?.state, data);
      if (!result.ok || !session) return anomaly(result.ok ? 'session missing' : result.reason);
      // Просьба о паузе живёт до конца сессии: парковать уже нечего.
      const over = SESSION_MACHINE.terminal.includes(result.to);
      const moved = { ...session, state: result.to, parkAsked: over ? null : session.parkAsked };
      const sessions = { ...next.sessions, [data.sessionId]: moved };
      if (!over || !session.parkAsked) return { ...next, sessions };
      // Сессия кончилась при просьбе о паузе: повтор шага пишет продолжение с этой причиной.
      const park = { ...session.parkAsked, sessionId: data.sessionId };
      return {
        ...next,
        sessions,
        observerParks: { ...next.observerParks, [session.stepId]: park },
      };
    }
    case 'check.transition': {
      const data = (line as JournalLine<'check.transition'>).data;
      const current =
        own(next.checks, data.checkRunId)?.state ??
        (data.from === CHECK_MACHINE.initial ? data.from : undefined);
      const result = applyTransition(CHECK_MACHINE, current, data);
      if (!result.ok) return anomaly(result.reason);
      const known = own(next.checks, data.checkRunId);
      return {
        ...next,
        checks: { ...next.checks, [data.checkRunId]: { ...known, state: result.to } },
      };
    }
    case 'check.requested': {
      // Личность прогона (G24): проверка, единица, ключ — то, без чего прогон после краха не
      // возобновить и не снять. Начало — `queued`, как у машины.
      const data = (line as JournalLine<'check.requested'>).data;
      if (own(next.checks, data.checkRunId)) return twice('check', data.checkRunId);
      return {
        ...next,
        checks: { ...next.checks, [data.checkRunId]: { state: CHECK_MACHINE.initial, run: data } },
      };
    }
    case 'check.recorded': {
      const data = (line as JournalLine<'check.recorded'>).data;
      const check = own(next.checks, data.checkRunId);
      if (!check) return anomaly(`check.recorded: unknown check ${data.checkRunId}`);
      // Запись одна на прогон: вторая с другим номером — аномалия, первая остаётся.
      if (check.recordId !== undefined && check.recordId !== data.recordId)
        return anomaly(`check.recorded: ${data.checkRunId} already recorded ${check.recordId}`);
      return {
        ...next,
        checks: { ...next.checks, [data.checkRunId]: { ...check, recordId: data.recordId } },
      };
    }
    case 'human.asked': {
      const data = (line as JournalLine<'human.asked'>).data;
      if (own(next.asks, data.askId)) return twice('ask', data.askId);
      const ask: AskRecord = {
        state: ASK_MACHINE.initial,
        point: data.point,
        source: data.source,
        dedupe: data.dedupe,
        stepId: line.stepId ?? null,
        lateAnswer: false,
        defaultAction: data.defaultAction,
      };
      return { ...next, asks: { ...next.asks, [data.askId]: ask } };
    }
    case 'ask.transition': {
      const data = (line as JournalLine<'ask.transition'>).data;
      const ask = own(next.asks, data.askId);
      const result = applyTransition(ASK_MACHINE, ask?.state, data);
      if (!result.ok || !ask) return anomaly(result.ok ? 'ask missing' : result.reason);
      return { ...next, asks: { ...next.asks, [data.askId]: { ...ask, state: result.to } } };
    }
    case 'publish.transition': {
      const data = (line as JournalLine<'publish.transition'>).data;
      const current =
        own(next.publish, data.unitId)?.state ??
        (data.from === PUBLISH_MACHINE.initial ? data.from : undefined);
      const result = applyTransition(PUBLISH_MACHINE, current, data);
      if (!result.ok) return anomaly(result.reason);
      return { ...next, publish: { ...next.publish, [data.unitId]: { state: result.to } } };
    }
    case 'action.started': {
      const d = (line as JournalLine<'action.started'>).data;
      if (own(next.actions, d.actionId)) return twice('action', d.actionId);
      const action = {
        kind: d.kind,
        target: d.target,
        idempotencyHint: d.idempotencyHint,
        status: 'started' as const,
        startedSeq: line.seq,
        startedAt: line.at,
      };
      return { ...next, actions: { ...next.actions, [d.actionId]: action } };
    }
    case 'action.done':
    case 'action.failed': {
      const d = line.data as { actionId: string; code?: string };
      const action = own(next.actions, d.actionId);
      if (!action) return anomaly(`action ${d.actionId} finished without start`);
      const status = line.kind === 'action.done' ? ('done' as const) : ('failed' as const);
      const updated = { ...action, status, ...(d.code ? { code: d.code } : {}) };
      return { ...next, actions: { ...next.actions, [d.actionId]: updated } };
    }
    case 'decision': {
      // Сверка не смогла узнать исход и спросила человека: действие ждёт ответа, а не новой
      // сверки на каждой загрузке (иначе вопрос множится).
      const d = (line as JournalLine<'decision'>).data;
      const out = d.output as {
        actionId?: unknown;
        verdict?: unknown;
        fired?: unknown;
        action?: unknown;
      } | null;
      // Решение наблюдателя с подсказкой ждёт свою строку `signal` (её `cause` — эта строка): там
      // подсказка ляжет в сессию уже с decisionId, которым её снимет доставка.
      if (d.class === 'observer' && out?.fired === true && out.action === 'hint') {
        const hintDecisions = { ...next.hintDecisions, [String(line.seq)]: d.decisionId };
        return { ...next, hintDecisions };
      }
      // Повтор запаркованного шага записал свою строку маршрута — метка паузы снята.
      if ((d.class === 'tier' || d.class === 'continuation') && line.stepId) {
        if (!own(next.observerParks, line.stepId)) return next;
        const { [line.stepId]: _taken, ...observerParks } = next.observerParks;
        return { ...next, observerParks };
      }
      // Класс задачи (этап 11, `conductor/classify`): последнее решение действует.
      if (d.class === 'classify') return leadClassAfter(next, out, line.seq);
      if (d.class !== 'reconcile' || !out) return next;
      // Человек ответил «повторить сверку» (`conductor/reconcile.ts` `settleReconcileAnswer`):
      // действие снова начатое — сверка прочтёт факт заново. Такая строка бывает только после
      // вопроса, поэтому старые журналы и снимки этой свёрткой не меняются.
      const recheck = out.verdict === 'retry' && (out as { by?: unknown }).by === 'human-recheck';
      if (out.verdict !== 'ask' && !recheck) return next;
      const actionId = typeof out.actionId === 'string' ? out.actionId : '';
      const action = own(next.actions, actionId);
      if (!action)
        return anomaly(`reconcile ${String(out.verdict)} for unknown action ${actionId}`);
      if (recheck && action.status !== 'awaiting-human') return next;
      const status = recheck ? ('started' as const) : ('awaiting-human' as const);
      return { ...next, actions: { ...next.actions, [actionId]: { ...action, status } } };
    }
    case 'command.received': {
      const d = (line as JournalLine<'command.received'>).data;
      if (!line.cmdId) return anomaly('command without cmdId');
      if (own(next.commands, line.cmdId)) return twice('command', line.cmdId);
      const record = {
        kind: d.kind,
        status: 'received' as const,
        receivedSeq: line.seq,
        proof: d.proof,
        bodyHash: commandBodyHash(d),
        ...((line.masked ?? 0) > 0 ? { masked: true } : {}),
        ...(d.kind === 'pause' ? { now: (d.fields as { now?: unknown }).now === true } : {}),
      };
      return { ...next, commands: { ...next.commands, [line.cmdId]: record } };
    }
    case 'command.applied':
    case 'command.rejected': {
      const command = line.cmdId ? own(next.commands, line.cmdId) : undefined;
      if (!command || !line.cmdId) return anomaly('command outcome without received');
      const d = line.data as { outcome?: unknown; code?: string; reason?: string };
      const status = line.kind === 'command.applied' ? ('applied' as const) : ('rejected' as const);
      const record = { ...command, status, outcomeSeq: line.seq, ...d };
      return { ...next, commands: { ...next.commands, [line.cmdId]: record } };
    }
    case 'resource.created': {
      const d = (line as JournalLine<'resource.created'>).data;
      if (own(next.resources, d.rid)) return twice('resource', d.rid);
      return {
        ...next,
        resources: { ...next.resources, [d.rid]: { kind: d.kind, status: 'live' } },
      };
    }
    case 'resource.released':
    case 'resource.verified':
    case 'resource.leak': {
      const d = line.data as { rid: string };
      const resource = own(next.resources, d.rid);
      if (!resource) return anomaly(`resource ${d.rid} unknown`);
      const status =
        line.kind === 'resource.released'
          ? 'released'
          : line.kind === 'resource.verified'
            ? 'verified'
            : 'leak';
      return { ...next, resources: { ...next.resources, [d.rid]: { ...resource, status } } };
    }
    case 'lease.acquired': {
      const d = (line as JournalLine<'lease.acquired'>).data;
      return {
        ...next,
        lease: { leaseId: d.leaseId, takeovers: next.lease.takeovers + (d.takeoverOf ? 1 : 0) },
      };
    }
    case 'lease.released':
      return { ...next, lease: { ...next.lease, leaseId: null } };
    case 'journal.repaired':
      return {
        ...next,
        counters: {
          ...next.counters,
          repairedBytes:
            next.counters.repairedBytes + (line as JournalLine<'journal.repaired'>).data.bytes,
        },
      };
    case 'error':
      return { ...next, counters: { ...next.counters, errors: next.counters.errors + 1 } };
    case 'clock.jump':
      return { ...next, counters: { ...next.counters, clockJumps: next.counters.clockJumps + 1 } };
    case 'budget.state': {
      // Бюджет помнится по области (этап 5); срок шага из той же строки ведёт модуль этапа 4.
      const budgeted = recordBudget(next, line as JournalLine<'budget.state'>);
      return reduceStage4(budgeted, line, anomaly) ?? budgeted;
    }
    // Этап 11: дерево агентов и карточку приёма читают свои свёртки (`agents-view`, приём) по
    // журналу; состояние задачи эти строки не меняют.
    case 'tool.started':
    case 'agent.spawned':
    case 'agent.ended':
    case 'bg.started':
    case 'bg.ended':
      return next;
    case 'intake.card': {
      // Карточка приёма принята (этап 11): шаг разбора, не начатый до неё, пропускается.
      const { by } = (line as JournalLine<'intake.card'>).data;
      const lead = next.lead ?? { card: null, taskClass: null };
      return { ...next, lead: { ...lead, card: { by, seq: line.seq } } };
    }
    default:
      // Виды этапов 4 и 5 — свои модули; прочие (телеметрия, решения…) состояния задачи не
      // меняют: их читают по журналу части, которым они нужны.
      return (
        reduceStage4(next, line, anomaly) ??
        reduceStage5(next, line, anomaly) ??
        reduceStage12(next, line, anomaly) ??
        reduceStage18(next, line, anomaly) ??
        next
      );
  }
}

/** Класс из решения `classify` (`output.class`); чужое значение класс не меняет. */
function leadClassAfter(state: TaskFoldState, out: unknown, seq: number): TaskFoldState {
  const value = (out as { class?: unknown } | null)?.class;
  if (!TASK_CLASSES.some((c) => c === value)) return state;
  const lead = state.lead ?? { card: null, taskClass: null };
  return { ...state, lead: { ...lead, taskClass: { class: value as TaskClass, seq } } };
}

/** Пауза помнит, «сейчас» ли её просили (G10); продолжение и конец задачи её снимают. */
function pauseAfter(
  state: TaskFoldState,
  line: JournalLine,
  event: string,
): TaskFoldState['pause'] {
  if (event === 'pause') {
    const command = line.cmdId ? own(state.commands, line.cmdId) : undefined;
    return { seq: line.seq, now: command?.now === true };
  }
  return event === 'resume' || event === 'cancel' || event === 'fail' ? null : state.pause;
}

/** Новая версия сценария действует со следующего шага (02:35): шаг на ней — правка применена. */
function scenarioAtStep(
  current: TaskFoldState['scenario'],
  ref: ScenarioRef,
): TaskFoldState['scenario'] {
  if (!current) return current;
  const pending = current.pending;
  if (pending && pending.to.id === ref.id && pending.to.version === ref.version)
    return { ...current, ref, pending: null };
  return current;
}
