import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { CommandEnvelope } from '@agentdeck/contracts/core/commands';
import type { JournalDataV1, JournalKeyFields } from '@agentdeck/contracts/core/journal';
import type { StepDoneCall } from '@agentdeck/contracts/core/model-tools';
import type { Scenario, ScenarioRef } from '@agentdeck/contracts/core/scenario';
import type { SendOrigin } from '@agentdeck/contracts/core/user-layer';
import { applyAnswer } from '../../commands/answer.ts';
import { dlpSecretMask } from '../../../bootstrap/secret-mask.ts';
import { commandEnv } from '../../commands/__fixtures__/command-env.ts';
import { raiseHumanPoint } from '../../human/raise.ts';
import { presetOf } from '../../scenario/presets.ts';
import type { SeatPort } from '../../schedule/schedule.types.ts';
import {
  CREATED,
  deps as journalDeps,
  fakeClock,
  openFresh,
} from '../../../journal/__fixtures__/journal-harness.ts';
import type { MaskFn } from '../../../journal/journal.types.ts';
import { resume, type LiveTask, type ResumeDeps } from '../../../journal/resume.ts';
import { newId } from '../../../lib/ids/uuidv7.ts';
import { runTask } from '../run.ts';
import type {
  ConductorHooks,
  HookVerdict,
  PublishOutcome,
  RunDeps,
  RunEconomy,
  RunHandle,
  SessionEvents,
  SessionPort,
  SessionModelSwitch,
  SessionRefusal,
  StepCtx,
} from '../run.types.ts';

/**
 * Стенд исполнителя дирижёра: настоящий журнал на диске, настоящие `decideNext`, `raiseHumanPoint`
 * (E), команда ответа и пресеты (A); подделаны только сессия модели (сценарий поведения по шагу и
 * кругу) и крючки зон C/D/F (вердикт по шагу и кругу). Остальные зоны подключатся в волне 2.
 */

/** Что «модель» делает на отправку: заявление, заявление с блокирующей находкой, молчит, работает. */
export type Behaviour = 'claim' | 'claim-blocking' | 'silent' | 'hold';

export interface Script {
  /** По `<stepDefId>:<round>`; по умолчанию — `claim`. */
  model?: Record<string, Behaviour>;
  /** Поля заявления сверх общих по `<stepDefId>:<round>` (карта разведки и т. п.); по умолчанию — нет. */
  claims?: Record<string, Partial<Omit<StepDoneCall, 'stepId'>>>;
  /** Вердикт `postStep` по `<stepDefId>:<round>`; по умолчанию — да. */
  post?: Record<string, 'red' | 'unit' | 'edits'>;
  /** Разрешённые маршруты задачи; по умолчанию — один, `claude` через вход CLI. */
  routes?: JournalDataV1['task.created']['allowedRoutes'];
  /** `open` бросает (сбой ядра при запуске сессии, а не отказ дороги); строка — текст сбоя. */
  openThrows?: boolean | string;
  /**
   * Отказы дороги по очереди: каждый `open` берёт следующий, кончились — обычный запуск.
   * `'wait'` — подготовка ждёт маршрут, пока её не снимут (`signal`), и уходит отказом `aborted`.
   */
  openRefuses?: (SessionRefusal | 'wait')[];
  /**
   * Исходы отправок по очереди (D4): каждая отправка берёт следующий и отдаёт его обещание —
   * отказ значит, что насос вводную до CLI не донёс; кончились — обычная отправка.
   */
  sendFails?: (() => Promise<void>)[];
  /**
   * Отказ по виду отправки (F-01): зовётся на каждую отправку, не взявшую исход из `sendFails`;
   * ошибка — насос не донёс именно это слово (слово человека, напоминание, пинг прогрева),
   * `undefined` — отправка проходит.
   */
  sendRejects?: (send: {
    sessionId: string;
    cmdId: string;
    origin: SendOrigin;
    text: string;
  }) => Error | undefined;
  /**
   * Подтверждение записи (F-55): зовётся на каждую принятую отправку, обещание отдаётся отправке —
   * она не завершена, пока хост не подтвердил запись; `undefined` — подтверждена сразу. Без него
   * отправка завершается синхронно с записью в `sends`, и «после подтверждения» от «после записи»
   * не отличить.
   */
  sendAck?: (send: { sessionId: string; cmdId: string }) => Promise<void> | undefined;
  /** Первое снятие сессии падает с этой ошибкой (F-57): снятие сделано, обещание отвергнуто; один раз. */
  endRejects?: Error;
  /** Шаг ухода за вопросами (E) в мс настоящего времени; по умолчанию — как в ядре. */
  upkeepEveryMs?: number;
  /** Журнал событий исполнителя (`deps.note`) — то, что ядро пишет в свой лог. */
  note?: (event: string, data: Record<string, unknown>) => void;
  /** Порт экономики этапа 5 (W): окна, бриф/дельта, токены, прогрев. */
  economy?: RunEconomy;
  /**
   * Порт пишет строки сессии, как дорога: `session.started` (маршрут из суда `tier`, `resumeOf`
   * из решения продолжения) и `exited` на снятии — свёртка видит сессии и расход по ним.
   */
  journalSessions?: boolean;
  /**
   * Ответ публикатора по `<stepDefId>:<round>`; по умолчанию — опубликовано (MR 1). `null` —
   * крючка нет (шаг кончается `publisher-unwired`).
   */
  publish?: Record<string, PublishOutcome | null>;
  /** Текст задачи (`request.md` рядом с журналом, как его кладёт оценка); по умолчанию файла нет. */
  request?: string;
  /** Язык панели, с которой задача запущена (`task.created.lang`); по умолчанию поля нет. */
  lang?: 'ru' | 'en';
  /** Потолок задачи (`task.created.modelCeiling`); по умолчанию — `null`, как в `CREATED`. */
  modelCeiling?: string | null;
  /** Профиль ведения при запуске (`task.created.lead`, этап 11); по умолчанию поля нет. */
  lead?: JournalDataV1['task.created']['lead'];
  /** Закреплённый пол плана (`task.created.planFloor`, P213); по умолчанию поля нет — пола нет. */
  planFloor?: JournalDataV1['task.created']['planFloor'];
  /**
   * Роль единицы 0 (`unit.created.role`, этап 11): стенд сам пишет единицу с ролью до запуска,
   * как её пишет принятое деление; по умолчанию единицу создаёт исполнитель, без роли.
   */
  unitRole?: NonNullable<JournalDataV1['unit.created']['role']>;
  /** Каталог задач стенда (общий у нескольких стендов — выученное читает их журналы); по умолчанию свой. */
  tasksDir?: string;
  /** Порт мест сеансов (этап 11, P141); по умолчанию нет — места не считаются. */
  allocator?: SeatPort;
  /** Перечитать вход маршрута (этап 12, P170); по умолчанию порта нет — `unknown`. */
  loginState?: RunDeps['loginState'];
  /** Задача идёт оценкой (`draft → estimating`), а не запуском: шаги до точки деления. */
  estimate?: boolean;
  /**
   * Через сколько мс модель отвечает на отправку (по умолчанию — на ближайшем ходе событий). Сессия,
   * живущая дольше круга цикла, как настоящая: тест места видит соседа, ждущего занятое место.
   */
  behaveDelayMs?: number;
  /**
   * Маска журнала стенда; по умолчанию настоящая `dlpSecretMask`, как у ядра в работе: журнал без
   * маски скрыл бы сбой, где строка свёртки читается как секрет (ts-s-01). Другая функция — только
   * там, где проверяется сама маска.
   */
  mask?: MaskFn;
  /**
   * Поля-ключи свёртки, проходящие маску как есть (`JOURNAL_KEY_FIELDS` по умолчанию у писателя);
   * `{}` воспроизводит журнал до исправления: настоящая маска снова читает ключ как секрет.
   */
  keyFields?: JournalKeyFields;
  /**
   * Потолок решений `next` стенда: на нём исполнитель снимается (`stop('keep')`). Ограничивает
   * цикл, который из-за ошибки крутится без конца и держит таймеры vitest.
   */
  maxDecisions?: number;
  /** Каталог копии единицы для крючков (настоящий репозиторий в проверках ручных правок); нет — null. */
  copyDirOf?: (unitId: string) => string | null;
  /** Провайдер по умолчанию задачи (`task.created.defaultAdapter`, этап 18); по умолчанию поля нет. */
  defaultAdapter?: string;
  /** Пути единицы с ролью (`unit.created.ownedPaths`); по умолчанию `**`. */
  unitPaths?: string[];
  /** Репозитории задачи (`task.created.repos`); по умолчанию — из `CREATED`. */
  repos?: JournalDataV1['task.created']['repos'];
  /** Строки журнала до запуска (решение `classify` и т. п.), после единицы. */
  before?: (task: LiveTask) => void;
  /** Свой порт сессий (заглушка модели по проводу); по умолчанию `FakePort`. */
  portOf?: (script: Script) => FakePort;
}

export const ROUTE: JournalDataV1['task.created']['allowedRoutes'][number] = {
  adapter: 'claude',
  route: { kind: 'cli-login', id: 'claude-login' },
  modelPattern: '*',
};

interface FakeSession {
  stepId: string;
  on: SessionEvents;
  ended: boolean;
  sends: { text: string; cmdId: string; origin: SendOrigin }[];
}

export class FakePort implements SessionPort {
  readonly sessions = new Map<string, FakeSession>();
  readonly ends: { sessionId: string; mode: 'soft' | 'tree' }[] = [];
  /** Сессии, чья отправка взяла исход из `sendFails`, по порядку. */
  readonly failedSends: string[] = [];
  /** Сессия, которую `open` прикрепит вместо новой (P10/P11: та же после перезапуска ядра). */
  reattach: string | null = null;
  task!: LiveTask;
  protected script: Script;
  constructor(script: Script) {
    this.script = script;
  }

  /** Каждый запуск сессии с тем, что исполнитель о шаге передал (маршрут зоны A). */
  readonly opened: StepCtx[] = [];

  /** Спросы маршрута после хода с ошибкой маршрута (`route-retry`): id сеансов по порядку. */
  readonly consults: string[] = [];
  /** Ответ спроса: `null` — маршрут жив по тому же адресу; отказ — шаг кончается `no-route`. */
  consultAnswer: SessionRefusal | null = null;

  /** Спрос висит (перезагрузка своей модели), пока его не отпустят или не снимут сигналом. */
  consultHangs = false;
  /** Снятия висящих спросов сигналом исполнителя (остановка ядра, конец задачи). */
  consultAborts = 0;
  private readonly hanging: (() => void)[] = [];

  consult(sessionId: string, signal?: AbortSignal): Promise<SessionRefusal | null> {
    this.consults.push(sessionId);
    if (!this.consultHangs) return Promise.resolve(this.consultAnswer);
    return new Promise<SessionRefusal | null>((done) => {
      this.hanging.push(() => done(this.consultAnswer));
      const leave = (): void => {
        this.consultAborts += 1;
        done({ reason: 'consult aborted', kind: 'aborted' });
      };
      if (signal?.aborted) leave();
      else signal?.addEventListener('abort', leave, { once: true });
    });
  }

  /** Смены модели живой сессии (фаза N) по порядку: что исполнитель попросил у CLI. */
  readonly modelSwitches: { sessionId: string; model: string; requestId: string }[] = [];
  /** Ответ CLI на смену; `null` — `success` с названной моделью. */
  switchAnswer: SessionModelSwitch | null = null;

  setModel(sessionId: string, model: string, requestId: string): Promise<SessionModelSwitch> {
    this.modelSwitches.push({ sessionId, model, requestId });
    // Ответ CLI приходит по трубе — отдельной задачей цикла событий, не микрозадачей.
    const answer = this.switchAnswer ?? { ok: true as const, model };
    return new Promise((resolve) => setTimeout(() => resolve(answer), 0));
  }

  /** Отпустить висящие спросы с ответом `consultAnswer`. */
  releaseConsults(): void {
    for (const done of this.hanging.splice(0)) done();
  }

  /** Снятия подготовки, дошедшие до ждущего `open` (`openRefuses: 'wait'`). */
  aborts = 0;
  /** Причины этих снятий (`signal.reason`): остановка ядра — `core-stop`, конец задачи — нет. */
  readonly abortReasons: unknown[] = [];

  open(s: StepCtx, _brief: unknown, on: SessionEvents, signal?: AbortSignal) {
    this.opened.push(s);
    if (this.script.openThrows) {
      const text = typeof this.script.openThrows === 'string' ? this.script.openThrows : undefined;
      return Promise.reject(new Error(text ?? 'open blew up'));
    }
    const refusal = this.script.openRefuses?.shift();
    if (refusal === 'wait')
      return new Promise<{ ok: false } & SessionRefusal>((done) => {
        const leave = (): void => {
          this.aborts += 1;
          this.abortReasons.push(signal?.reason);
          done({ ok: false, reason: 'aborted: route acquire', kind: 'aborted' });
        };
        // Подготовка, снятая ещё до `open` (поздний путь `stop`), события `abort` уже не получит.
        if (signal?.aborted) leave();
        else signal?.addEventListener('abort', leave);
      });
    if (refusal) return Promise.resolve({ ok: false as const, ...refusal });
    const resumed = this.reattach !== null && this.sessions.get(this.reattach)?.stepId === s.stepId;
    const sessionId = resumed ? this.reattach! : newId();
    this.reattach = null;
    const prev = this.sessions.get(sessionId);
    this.sessions.set(sessionId, { stepId: s.stepId, on, ended: false, sends: prev?.sends ?? [] });
    if (this.script.journalSessions && !resumed) this.journalStart(s, sessionId);
    return Promise.resolve({ ok: true as const, sessionId, resumed });
  }

  /** Строки запуска, как у дороги: маршрут — суд `tier`, `resumeOf` — решение продолжения. */
  private journalStart(s: StepCtx, sessionId: string): void {
    const tier = s.routing?.tier;
    const cont = s.routing?.continuation;
    const route = tier?.ok ? tier.route : ROUTE.route;
    this.task.append({
      kind: 'session.started',
      actor: 'core',
      stepId: s.stepId,
      sessionId,
      data: {
        sessionId,
        stepId: s.stepId,
        adapter: tier?.ok ? tier.adapter : 'claude',
        cliVersion: '1',
        route,
        hops: [],
        credentialKind: 'none',
        modelAsked: tier?.ok ? tier.model : null,
        modelServed: null,
        effort: null,
        hostPid: process.pid,
        hostStart: `start-${process.pid}`,
        cliPid: null,
        cliStart: null,
        cwd: '/w',
        argv: [],
        resumeOf: cont?.mode === 'same-session' ? cont.sessionId : null,
        cacheAgeMs: cont?.mode === 'same-session' ? cont.numbers.cacheAgeMs : null,
      },
    });
    this.task.append({
      kind: 'session.transition',
      actor: 'core',
      sessionId,
      data: { sessionId, event: 'spawned', from: 'starting', to: 'live' },
    });
  }

  /** Ход модели с расходом (свёртка v7 считает его в шаг сессии). */
  usage(
    stepId: string,
    tokens: {
      input: number;
      output: number;
      cacheWrite?: number;
      cacheWrite1h?: number;
      cacheRead?: number;
      /** Окно, которое назвала сама сессия (`result.modelUsage`); нет — сессия не назвала. */
      contextWindow?: number;
    },
  ): void {
    for (const [sessionId, s] of this.sessions) {
      if (s.stepId !== stepId || s.ended) continue;
      this.task.append({
        kind: 'turn.usage',
        actor: `session:${sessionId}`,
        sessionId,
        data: {
          sessionId,
          messageId: `m-${newId()}`,
          input: tokens.input,
          cacheRead: tokens.cacheRead ?? 0,
          cacheWrite: tokens.cacheWrite ?? 0,
          cacheWrite1h: tokens.cacheWrite1h ?? 0,
          output: tokens.output,
          routeId: ROUTE.route.id,
          model: 'model-a',
          subagent: false,
          parentSessionId: null,
          remainder: false,
          ...(tokens.contextWindow ? { contextWindow: tokens.contextWindow } : {}),
        },
      });
    }
  }

  send(
    sessionId: string,
    text: string,
    cmdId: string,
    origin: SendOrigin = 'platform',
  ): Promise<void> {
    const sess = this.sessions.get(sessionId);
    if (!sess || sess.ended) return Promise.resolve();
    // Дубль по ключу: та же отправка после перезапуска ядра не уходит второй раз. Заготовленный исход
    // из `sendFails` дубль не берёт — он достаётся следующей настоящей отправке (F-52); отказ по
    // виду (`sendRejects`) дубль судит, как и прежде: канал мог оборваться и на повторе.
    const dup = sess.sends.some((x) => x.cmdId === cmdId);
    const fails = dup ? undefined : this.script.sendFails?.shift();
    if (fails) {
      this.failedSends.push(sessionId);
      return fails();
    }
    const rejected = this.script.sendRejects?.({ sessionId, cmdId, origin, text });
    if (rejected) {
      this.failedSends.push(sessionId);
      return Promise.reject(rejected);
    }
    if (dup) return Promise.resolve();
    sess.sends.push({ text, cmdId, origin });
    if (this.script.behaveDelayMs)
      setTimeout(() => this.behave(sessionId), this.script.behaveDelayMs);
    else setImmediate(() => this.behave(sessionId));
    return this.script.sendAck?.({ sessionId, cmdId }) ?? Promise.resolve();
  }

  end(sessionId: string, mode: 'soft' | 'tree'): Promise<void> {
    this.ends.push({ sessionId, mode });
    const sess = this.sessions.get(sessionId);
    if (sess && !sess.ended && this.script.journalSessions) {
      const from = this.task.state.sessions[sessionId]?.state;
      if (from === 'live' || from === 'quiet' || from === 'starting')
        this.task.append({
          kind: 'session.transition',
          actor: 'core',
          sessionId,
          data: { sessionId, event: 'exited', from, to: 'ended' },
        });
    }
    if (sess) sess.ended = true;
    const bad = this.script.endRejects;
    this.script.endRejects = undefined;
    return bad ? Promise.reject(bad) : Promise.resolve();
  }

  /** Модель шага действует по сценарию сейчас (без новой отправки). */
  act(stepId: string, how?: Behaviour): void {
    for (const [id, s] of this.sessions) {
      if (s.stepId !== stepId || s.ended) continue;
      if (how) this.script.model = { ...this.script.model, [this.key(stepId)]: how };
      this.behave(id);
    }
  }

  private key(stepId: string): string {
    const rec = this.task.state.steps[stepId];
    return `${rec?.stepDefId}:${rec?.round}`;
  }

  private behave(sessionId: string): void {
    const sess = this.sessions.get(sessionId)!;
    const rec = this.task.state.steps[sess.stepId];
    if (!rec || sess.ended) return;
    const how = this.script.model?.[`${rec.stepDefId}:${rec.round}`] ?? 'claim';
    if (how === 'hold') return;
    if (how !== 'silent' && rec.state === 'running') {
      this.task.append({
        kind: 'step.claimed',
        actor: `session:${sessionId}`,
        stepId: sess.stepId,
        sessionId,
        data: {
          stepId: sess.stepId,
          sessionId,
          claim: {
            stepId: sess.stepId,
            outcome: 'done',
            requirements: [],
            summary: `${rec.stepDefId} round ${rec.round}`,
            ...this.script.claims?.[`${rec.stepDefId}:${rec.round}`],
            ...(how === 'claim-blocking'
              ? { findings: [{ file: 'a.ts', line: 1, severity: 'blocking' as const, text: 'x' }] }
              : {}),
          },
        },
      });
    }
    sess.on.turnEnded();
  }

  /** Конец хода без отправки (модель сама закончила работу, «держала» шаг). */
  turnEnd(stepId: string): void {
    for (const s of this.sessions.values()) if (s.stepId === stepId && !s.ended) s.on.turnEnded();
  }

  toolOpen(stepId: string, delta: 1 | -1): void {
    for (const s of this.sessions.values()) if (s.stepId === stepId && !s.ended) s.on.tool(delta);
  }
}

/** Крючки C/D/F как вердикт по шагу и кругу; что звали — по порядку. */
export function scriptedHooks(script: Script, calls: string[]): ConductorHooks {
  const verdict = (s: StepCtx): { verdict: HookVerdict; facts: Record<string, unknown> } => {
    const got = script.post?.[`${s.def.id}:${s.round}`];
    if (got === 'red') {
      return { verdict: { ok: false, stop: 'step', code: 'check-red', reason: 'r' }, facts: {} };
    }
    if (got === 'unit') {
      return { verdict: { ok: false, stop: 'unit', code: 'gate', reason: 'u' }, facts: {} };
    }
    return { verdict: { ok: true }, facts: { edits: got === 'edits' } };
  };
  return {
    postStep: async (s, claim) => {
      calls.push(`post:${s.def.id}:${s.round}:${claim ? 'claim' : 'none'}`);
      return verdict(s);
    },
    onPublish: async (s, compositionId) => {
      calls.push(`publish:${s.def.id}:${s.round}:${compositionId ?? 'none'}`);
      const key = `${s.def.id}:${s.round}`;
      const got = script.publish && key in script.publish ? script.publish[key] : undefined;
      return got === undefined ? { kind: 'published', mrIid: 1 } : got;
    },
    onTaskEnd: async (_t, at) => {
      calls.push(`task-end:${at}`);
    },
    onUnitEnd: async (u) => {
      calls.push(`unit-end:${u.unitId}`);
    },
  };
}

export interface Stand {
  task: LiveTask;
  port: FakePort;
  run: RunHandle;
  calls: string[];
  clock: ReturnType<typeof fakeClock>;
  /** Ответ человека настоящей командой `answer` (E) — шаг отпускает она, а не стенд. */
  answer(askId: string, answer: string): Promise<void>;
  /**
   * Перезапуск ядра: исполнитель умирает (сессии живы), журнал открывается `resume()` заново.
   * `between` — строки нового ядра до исполнителя (сверка загрузки: сессия мёртвого хоста → lost).
   */
  restart(between?: (task: LiveTask) => void): Promise<void>;
  stop(): Promise<void>;
  dir: string;
  taskId: string;
  /** Ждать строки журнала, удовлетворяющей условию (или уже выполненного условия). */
  until(pred: (t: LiveTask) => boolean, ms?: number): Promise<void>;
}

/**
 * Потолок решений `next`: на `max`-м решении исполнитель снимается (`stop('keep')`), как остановка ядра.
 * Снятие откладывается микрозадачей — подписчик зовётся изнутри `append` исполнителя, до конца записи.
 */
function capDecisions(task: LiveTask, handle: RunHandle, max: number): void {
  let seen = 0;
  const off = task.subscribe((line) => {
    if (line.kind !== 'decision' || (line.data as { class?: string }).class !== 'next') return;
    seen += 1;
    if (seen < max) return;
    off();
    queueMicrotask(() => void handle.stop('keep'));
  });
}

export async function stand(
  scenario: Scenario | ScenarioRef,
  script: Script = {},
  extraHooks: ConductorHooks[] = [],
): Promise<Stand> {
  const sc = 'steps' in scenario ? scenario : presetOf(scenario)!;
  const clock = fakeClock();
  const journalOf = (): ResumeDeps =>
    journalDeps({
      clock,
      now: () => clock.stamp().at,
      mask: script.mask ?? dlpSecretMask,
      ...(script.keyFields ? { keyFields: script.keyFields } : {}),
    });
  const { task, dir, taskId } = await openFresh(script.tasksDir, journalOf());
  if (script.request !== undefined) writeFileSync(join(dir, 'request.md'), script.request);
  task.append({
    kind: 'task.created',
    actor: 'core',
    data: {
      ...CREATED,
      scenario: { id: sc.id, version: sc.version },
      allowedRoutes: script.routes ?? [ROUTE],
      ...(script.request !== undefined ? { requirementsSource: 'request.md' } : {}),
      ...(script.lang ? { lang: script.lang } : {}),
      ...(script.modelCeiling === undefined ? {} : { modelCeiling: script.modelCeiling }),
      ...(script.lead ? { lead: script.lead } : {}),
      ...(script.planFloor ? { planFloor: script.planFloor } : {}),
      ...(script.defaultAdapter ? { defaultAdapter: script.defaultAdapter } : {}),
      ...(script.repos ? { repos: script.repos } : {}),
    },
  });
  if (script.unitRole) {
    const unitId = newId();
    task.append({
      kind: 'unit.created',
      actor: 'core',
      unitId,
      data: {
        unitId,
        name: 'unit',
        repoKey: CREATED.repos[0]?.repoKey ?? 'r1',
        branch: `agentdeck/${unitId.slice(-8)}`,
        ownedPaths: script.unitPaths ?? ['**'],
        after: [],
        contract: false,
        splitId: null,
        role: script.unitRole,
      },
    });
  }
  script.before?.(task);
  task.append({
    kind: 'task.transition',
    actor: 'core',
    data: script.estimate
      ? { taskId, event: 'estimate', from: 'draft', to: 'estimating' }
      : { taskId, event: 'launch', from: 'draft', to: 'running' },
  });
  const calls: string[] = [];
  const port = script.portOf ? script.portOf(script) : new FakePort(script);
  port.task = task;
  // Дополнительные крючки стоят ПЕРЕД скриптовым: красный вердикт скрипта обрывает обход зон
  // (F-199), и крючок-наблюдатель за ним (запись вывода проверки) уже не дошёл бы до шага.
  const hooks = [...extraHooks, scriptedHooks(script, calls)];
  const start = (t: LiveTask) => {
    const handle = startRun(t);
    if (script.maxDecisions !== undefined) capDecisions(t, handle, script.maxDecisions);
    return handle;
  };
  const startRun = (t: LiveTask) =>
    runTask(t, {
      hooks,
      scenarioOf: (ref) => (ref.id === sc.id && ref.version === sc.version ? sc : undefined),
      sessions: port,
      raise: (r) => raiseHumanPoint(t, r),
      now: () => clock.stamp().at,
      ...(script.upkeepEveryMs === undefined ? {} : { upkeepEveryMs: script.upkeepEveryMs }),
      ...(script.note ? { note: script.note } : {}),
      ...(script.economy ? { economy: script.economy } : {}),
      ...(script.allocator ? { allocator: script.allocator } : {}),
      ...(script.loginState ? { loginState: script.loginState } : {}),
      ...(script.copyDirOf ? { copyDirOf: script.copyDirOf } : {}),
    });
  const out: Stand = {
    task,
    port,
    run: start(task),
    calls,
    clock,
    dir,
    taskId,
    async until(pred, ms = 5_000) {
      const deadline = Date.now() + ms;
      while (!pred(out.task)) {
        if (Date.now() > deadline) throw new Error('until: condition not reached');
        await new Promise((r) => setTimeout(r, 5));
      }
    },
    async answer(askId, answer) {
      const command = {
        cmdId: newId(),
        kind: 'answer',
        target: { taskId },
        expectSeq: null,
        fields: { askId, answer },
      } as unknown as CommandEnvelope;
      await applyAnswer(out.task, command, commandEnv());
    },
    async restart(between) {
      await out.run.stop('keep');
      out.task.close();
      const again = await resume(dir, taskId, journalOf());
      if (!again.ok) throw new Error(again.reason);
      between?.(again.task);
      out.task = again.task;
      port.task = again.task;
      out.run = start(again.task);
    },
    async stop() {
      await out.run.stop();
      out.task.close();
    },
  };
  return out;
}

/** Попытки шагов по порядку: `<def>:<round>:<state>:<basis>`. */
export function attempts(task: LiveTask): string[] {
  return Object.values(task.state.steps)
    .sort((a, b) => a.startedSeq - b.startedSeq)
    .map((s) => `${s.stepDefId}:${s.round}:${s.state}:${s.basis ?? '-'}`);
}

/** Открытый вопрос по ключу (или первому совпадению префикса). */
export function openAsk(task: LiveTask, prefix: string): string | undefined {
  return Object.entries(task.state.asks).find(
    ([, a]) => a.state === 'open' && a.dedupe?.startsWith(prefix),
  )?.[0];
}
