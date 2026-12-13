/**
 * Сессии, идущие вне панели (терминал, VS Code), — под контролем с телефона:
 * вопросы агента, запросы прав и сообщения посреди хода.
 *
 * Вопросы и права. Хук `PermissionRequest` CLI запускает ОДНОВРЕМЕННО с
 * диалогом своего окна, и принимает первое решение: ответ хука закрывает окно
 * (CLI шлёт ему отмену), ответ в окне делает ответ хука ненужным (замер
 * 11.10.2026, claude 2.1.286, и в потоковом режиме VS Code, и в терминале).
 * Поэтому запрос не «уезжает» на телефон — он стоит в обоих местах. Хук панели
 * (`outside-relay-hook.mjs`) регистрирует запрос здесь и ждёт; телефон решает;
 * хук отдаёт решение CLI. Ответили в окне — хук видит результат вызова в
 * транскрипте и отпускает запрос сам.
 *
 * Сообщения. Человек пишет с телефона, пока агент работает: сообщение ждёт в
 * очереди сессии, и хук `PostToolUse` (после каждого шага) или `Stop` (в конце
 * хода) отдаёт его агенту — тот читает его на ближайшем шаге, не дожидаясь
 * конца хода.
 */
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  DECIDED_KEEP_MS,
  decisionLost,
  type DecidedAsk,
  type PhoneDecision,
  type ToolResultSeen,
} from './decision-proof.ts';

/**
 * Сколько запрос ждёт телефона, прежде чем хук отпустит его. Копия — `MAX_MS`
 * в `outside-relay-hook.mjs` (хук без сборки сюда не дотянется).
 */
export const RELAY_MAX_MS = 50 * 60 * 1000;
/** Сколько сервер держит один запрос ожидания хука. */
export const RELAY_WAIT_MS = 25 * 1000;
/**
 * Хук молчит дольше — он мёртв: CLI убивает хуки на выходе, и запрос, решённый
 * в окне перед самым выходом, иначе висел бы на телефоне до предела ожидания.
 * Живой хук спрашивает срезами по 3 с и, пока панель недоступна, повторяет
 * не реже раза в 2 с (`WAIT_SLICE_MS`, `RETRY_MAX_MS` в `outside-relay-hook.mjs`).
 * Вопрос, которого панель не знает (перезапуск), хук регистрирует заново: он
 * держит вопрос, а не память панели.
 */
export const HOOK_SILENT_MS = 15 * 1000;
/** Сколько доставленное сообщение остаётся видно на телефоне со статусом. */
export const DELIVERED_KEEP_MS = 30 * 60 * 1000;
/** Сколько ждёт недоставленное: дольше — ход давно кончился без хуков. */
const QUEUED_KEEP_MS = 6 * 60 * 60 * 1000;
/** Сколько отпущенных запросов помнит причину: старые вытесняются первыми. */
export const ENDED_KEEP = 500;

/** Кто отпустил запрос: `pc` — ответили в окне на компьютере (хук видел результат). */
export type ReleasedBy = 'pc' | 'elsewhere';

/**
 * Сколько помнится слежка моста агента за вызовом. Мост ждёт вызов срезами по 3 с, пока
 * вопрос жив, и каждый срез освежает метку; давняя метка — мост давно ушёл.
 */
export const WATCH_KEEP_MS = 10 * 60 * 1000;
/** Сколько вызовов со слежкой помнится разом: старые вытесняются первыми. */
export const WATCH_KEEP = 500;
/**
 * Мост потерян: его ожидание `/wait` кончилось, а нового нет столько. Живой мост ждёт вызов
 * заново сразу после конца среза (замер на стенде — десятки мс, след `watch-summary`), а после
 * сбоя запроса — через 1 с, и сдаётся после четырёх сбоев подряд: 10 с с запасом покрывают три
 * повтора, сон процесса под нагрузкой и не держат вопрос мёртвого моста дольше сверки-другой.
 * Ошибка в сторону живого моста — дубль, не потеря.
 */
export const BRIDGE_LOST_MS = 10_000;

/** Веха запроса для следа без содержимого (`relay-trace.ts`): только id и время. */
export type RelayTraceEvent = 'registered' | 'released' | 'watched' | 'watch-summary';

/** Слежка моста за одним вызовом: открытые ожидания, конец последнего, счёт и разрывы. */
interface Watch {
  /** Последнее движение слежки — начало или конец ожидания. */
  at: number;
  open: number;
  endedAt?: number;
  polls: number;
  /** Самый долгий разрыв между концом ожидания и следующим, мс. */
  maxGap: number;
  /** Таймер проверки «мост потерян» после конца ожидания. */
  timer?: ReturnType<typeof setTimeout>;
}

export interface OutsideAskInput {
  toolUseId: string;
  sessionId: string;
  cwd?: string;
  toolName: string;
  input?: unknown;
  /** Вызов субагента — для пометки «· субагент» в Telegram. */
  agentId?: string;
  /** Хук регистрирует вызов заново: прежняя регистрация пропала с перезапуском панели. */
  again?: boolean;
  /** Старт процесса хука, мс эпохи: в этот миг мост агента спрашивал панель. */
  startedAt?: number;
}

export type OutsideDecision =
  | { state: 'answered'; answers: { [question: string]: string } }
  | {
      state: 'decided';
      behavior: 'allow' | 'deny';
      /** Свой ответ владельца вместо «разрешить»: отказ, который несёт его текст агенту. */
      message?: string;
    };

/** Что получает хук на запрос ожидания. */
export type OutsideWait =
  | OutsideDecision
  | { state: 'released' }
  | { state: 'pending' }
  /** Запроса нет: сервер перезапускался или запрос уже забран. */
  | { state: 'unknown' };

type Outcome = OutsideDecision | { state: 'released' };

interface Entry {
  input: OutsideAskInput;
  askedAt: number;
  /** Когда хук последний раз спрашивал о запросе. */
  seenAt: number;
  outcome?: Outcome;
  waiters: Set<(outcome: Outcome) => void>;
}

/** Ждущий запрос — для сводки «что ждёт человека». */
export interface OutsidePending extends OutsideAskInput {
  askedAt: number;
}

interface Message {
  id: string;
  text: string;
  queuedAt: number;
  deliveredAt?: number;
  /** Метка клиента: повтор той же метки в сессии не ставит сообщение второй раз. */
  clientId?: string;
}

export interface OutsideRelayDeps {
  /** Включена ли пересылка (переключатель на телефоне и в настройках панели). */
  enabled: () => boolean;
  /** Сессия — прогон самой панели: её вопросы закрывает брокер панели. */
  ownSession: (sessionId: string) => boolean;
  now?: () => number;
  /**
   * Папка флагов очереди: файл сессии лежит, пока для неё есть сообщение. Хук
   * `PostToolUse` стоит на каждом шаге каждой сессии и без флага не ходит на
   * сервер вовсе — хук с HTTP шёл 80 мс, без него 47 мс (медиана 15 запусков,
   * 18.10.2026), а сообщение с телефона бывает редко. Нет папки — хук
   * спрашивает каждый раз.
   */
  flagDir?: string;
  /** След вех запроса без содержимого; сбой следа не касается запроса. */
  trace?: (event: RelayTraceEvent, facts: RelayTraceFacts) => void;
  /**
   * Мост агента следил за ждущим вызовом и пропал (`bridgeLost`): сверка ответов из Telegram
   * берёт вопрос на себя сразу, а не ближайшим проходом, — и тогда, когда опрос стоит (409).
   */
  onBridgeLost?: (toolUseId: string) => void;
  /**
   * Запрос отпущен — ответы из Telegram сверяются сразу, а не по расписанию:
   * сообщение о запросе закрывается вслед за ответом в окне. Сбой не касается запроса.
   */
  onReleased?: (toolUseId: string, by: ReleasedBy) => void;
  /**
   * Результат вызова в транскрипте (`decision-proof.ts`): `null` — пока нет,
   * `undefined` — не прочесть. По нему видно, чьё решение (о правах или ответ на вопрос) применил CLI,
   * когда окно и телефон ответили разом. Не задан — решение телефона не сверяется.
   */
  resultOf?: (ask: DecidedAsk) => ToolResultSeen | null | undefined;
}

/** Решение телефона (о правах или ответ на вопрос), которое CLI мог не применить: окно ответило раньше. */
interface Decided extends DecidedAsk {
  phone: PhoneDecision;
  at: number;
}

/** Факты вехи следа: `count` — сколько раз мост ждал вызов (`watch-summary`). */
interface RelayTraceFacts {
  toolUseId: string;
  sessionId?: string;
  by?: string;
  ms?: number;
  count?: number;
}

/** Метка в папке флагов: сервер их пишет, отсутствие флага значит «пусто». */
const RELAY_FLAG_MARKER = '.server';

/** Имя флага сессии — то же правило в `outside-relay-hook.mjs`. */
export const relayFlagName = (sessionId: string): string => sessionId.replace(/[^a-zA-Z0-9-]/g, '');

export class OutsideRelay {
  private readonly asks = new Map<string, Entry>();
  private readonly messages = new Map<string, Message[]>();
  /** Когда хуки панели последний раз отзывались из сессии. */
  private readonly hookedAt = new Map<string, number>();
  /** Слежка моста агента за вызовом (`noteWatch`), порядок вставки — по свежести. */
  private readonly watches = new Map<string, Watch>();
  /** Чем кончились отпущенные запросы — Telegram закрывает сообщение по причине. */
  private readonly ended = new Map<string, { by: ReleasedBy; at: number }>();
  /** Решения и ответы с телефона, ещё не сверенные с транскриптом. */
  private readonly decided = new Map<string, Decided>();
  private readonly now: () => number;
  private readonly deps: OutsideRelayDeps;
  private counter = 0;

  constructor(deps: OutsideRelayDeps) {
    this.deps = deps;
    this.now = deps.now ?? Date.now;
    // Старые флаги не чистятся: лишний флаг стоит хуку один запрос, и этот же
    // запрос его снимает, а чистка из второй панели (прогоны QA) сняла бы чужой.
    this.flagFile(RELAY_FLAG_MARKER, 'write');
  }

  private flagFile(name: string, op: 'write' | 'remove'): void {
    const dir = this.deps.flagDir;
    if (!dir || !name) return;
    try {
      if (op === 'remove') rmSync(join(dir, name), { force: true });
      else {
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, name), '');
      }
    } catch {
      // Флаг — ускорение: без него хук просто идёт на сервер.
    }
  }

  /** Хук сообщил о запросе. `false` — перехвата нет, решает только окно. */
  register(input: OutsideAskInput): boolean {
    this.sweep();
    this.hookedAt.set(input.sessionId, this.now());
    if (!this.deps.enabled() || this.deps.ownSession(input.sessionId)) return false;
    // Отпущен раньше, чем хук успел спросить: мост агента ответил из Telegram первым.
    // Решённый вызов не перехватывается — иначе он висел бы во «Входящих» и на телефоне.
    if (this.ended.has(input.toolUseId)) return false;
    const known = this.asks.get(input.toolUseId);
    if (known) known.seenAt = this.now();
    else {
      const now = this.now();
      this.asks.set(input.toolUseId, { input, askedAt: now, seenAt: now, waiters: new Set() });
      this.traced('registered', { toolUseId: input.toolUseId, sessionId: input.sessionId });
    }
    return true;
  }

  /**
   * Вызов зарегистрирован заново после перезапуска панели: что ответил мосту агента
   * `GET /api/outside/relay` в миг вопроса, этой панели неизвестно — шлёт она
   * (`relay-owner.ts`), дубль лучше потери.
   */
  reclaimed(toolUseId: string): boolean {
    return this.asks.get(toolUseId)?.input.again === true;
  }

  /**
   * Когда стартовал хук вызова — около этого мига мост агента спрашивал панель, а
   * регистрация приходит позже. Не позже регистрации: часы у них одни, но хук мог
   * прислать что угодно.
   */
  hookStartedAt(toolUseId: string): number | undefined {
    const entry = this.asks.get(toolUseId);
    const started = entry?.input.startedAt;
    return entry && started !== undefined ? Math.min(started, entry.askedAt) : undefined;
  }

  /**
   * Ожидание вызова через `/wait`. Хук панели помечает свои (`own`); ожидание без пометки —
   * слежка моста агента в Telegram: он ждёт вызов так только после того, как сам прислал
   * вопрос. Этим панель подтверждает уступку (`relay-owner.ts`): мост решает и по окружению
   * своей сессии, которого панель не видит, и может вопрос пропустить. Слежка до регистрации
   * (мост нашёл вызов в транскрипте раньше хука панели) тоже засчитана. Возвращает конец
   * ожидания: его зовут, когда `/wait` ответил, — по концам видно, что мост пропал (`bridgeLost`).
   */
  noteWatch(toolUseId: string, own: boolean): () => void {
    if (own) return () => undefined;
    const now = this.now();
    const known = this.watches.get(toolUseId);
    const watch: Watch = known ?? { at: now, open: 0, polls: 0, maxGap: 0 };
    if (watch.open === 0 && watch.endedAt !== undefined) {
      watch.maxGap = Math.max(watch.maxGap, now - watch.endedAt);
    }
    if (watch.timer) clearTimeout(watch.timer);
    delete watch.timer;
    watch.open += 1;
    watch.polls += 1;
    watch.at = now;
    this.watches.delete(toolUseId);
    this.watches.set(toolUseId, watch);
    for (const [id, one] of this.watches) {
      if (this.watches.size <= WATCH_KEEP && one.at >= now - WATCH_KEEP_MS) break;
      this.forgetWatch(id);
    }
    if (!known) {
      const entry = this.asks.get(toolUseId);
      this.traced('watched', {
        toolUseId,
        ...(entry ? { by: 'bridge', ms: now - entry.askedAt } : { by: 'bridge-early' }),
      });
    }
    let ended = false;
    return () => {
      if (ended) return;
      ended = true;
      this.endWatch(toolUseId, watch);
    };
  }

  /** Ожидание моста кончилось: последнее — проверка «мост потерян» через `BRIDGE_LOST_MS`. */
  private endWatch(toolUseId: string, watch: Watch): void {
    if (this.watches.get(toolUseId) !== watch) return;
    const now = this.now();
    watch.open = Math.max(0, watch.open - 1);
    watch.at = now;
    watch.endedAt = now;
    if (watch.open > 0 || !this.asks.has(toolUseId)) return;
    watch.timer = setTimeout(() => {
      delete watch.timer;
      if (!this.bridgeLost(toolUseId) || !this.isPending(toolUseId)) return;
      try {
        this.deps.onBridgeLost?.(toolUseId);
      } catch {
        // Толчок — ускорение: без него вопрос возьмёт ближайшая сверка.
      }
    }, BRIDGE_LOST_MS + 50);
    watch.timer.unref?.();
  }

  private forgetWatch(toolUseId: string): void {
    const watch = this.watches.get(toolUseId);
    if (watch?.timer) clearTimeout(watch.timer);
    this.watches.delete(toolUseId);
  }

  /** Мост агента следил за вызовом — значит, прислал вопрос сам (`noteWatch`). */
  bridgeWatched(toolUseId: string): boolean {
    const watch = this.watches.get(toolUseId);
    return watch !== undefined && watch.at >= this.now() - WATCH_KEEP_MS;
  }

  /**
   * Мост следил за вызовом и пропал: ожиданий нет, последнее кончилось `BRIDGE_LOST_MS` назад
   * (умер без сигнала, сдался после сбоев). Вопрос, уступленный ему, шлёт панель (`relay-owner.ts`).
   */
  bridgeLost(toolUseId: string): boolean {
    const watch = this.watches.get(toolUseId);
    if (!watch || watch.open > 0 || watch.endedAt === undefined) return false;
    return this.now() - watch.endedAt >= BRIDGE_LOST_MS;
  }

  /** Вопрос решён: сколько раз мост ждал вызов и самый долгий разрыв — замер для `BRIDGE_LOST_MS`. */
  private summarizeWatch(toolUseId: string): void {
    const watch = this.watches.get(toolUseId);
    if (!watch) return;
    if (watch.timer) clearTimeout(watch.timer);
    delete watch.timer;
    this.traced('watch-summary', {
      toolUseId,
      by: 'bridge',
      ms: watch.maxGap,
      count: watch.polls,
    });
  }

  private traced(event: RelayTraceEvent, facts: RelayTraceFacts): void {
    try {
      this.deps.trace?.(event, facts);
    } catch {
      // След — диагностика: запрос от него не зависит.
    }
  }

  /** Ждёт решения не дольше `ms`. Решение отдаётся один раз — запись уходит. */
  wait(toolUseId: string, ms = RELAY_WAIT_MS): Promise<OutsideWait> {
    const entry = this.asks.get(toolUseId);
    if (!entry) return Promise.resolve({ state: 'unknown' });
    entry.seenAt = this.now();
    if (entry.outcome) return Promise.resolve(this.take(toolUseId, entry.outcome));
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        entry.waiters.delete(onOutcome);
        entry.seenAt = this.now();
        resolve({ state: 'pending' });
      }, ms);
      const onOutcome = (outcome: Outcome): void => {
        clearTimeout(timer);
        resolve(this.take(toolUseId, outcome));
      };
      entry.waiters.add(onOutcome);
    });
  }

  /**
   * Решение с телефона. `false` — запроса уже нет (ответили в окне, отпущен,
   * истёк) или решение не того рода: на вопрос отвечают вариантами, на права —
   * «разрешить / запретить».
   */
  decide(toolUseId: string, decision: OutsideDecision): boolean {
    const entry = this.asks.get(toolUseId);
    if (!entry) return false;
    const isQuestion = entry.input.toolName === 'AskUserQuestion';
    if (isQuestion !== (decision.state === 'answered')) return false;
    if (!this.settle(toolUseId, decision)) return false;
    if (this.deps.resultOf) {
      this.decided.set(toolUseId, {
        sessionId: entry.input.sessionId,
        toolUseId,
        ...(entry.input.agentId ? { agentId: entry.input.agentId } : {}),
        phone: decision.state === 'decided' ? decision.behavior : { answers: decision.answers },
        at: this.now(),
      });
      while (this.decided.size > ENDED_KEEP) {
        const oldest = this.decided.keys().next().value;
        if (oldest === undefined) break;
        this.decided.delete(oldest);
      }
    }
    return true;
  }

  /**
   * Отпустить: хук выходит без решения, остаётся окно. `by: 'pc'` — хук видел
   * ответ в окне; причина живёт отдельно от записи (`endedOf`), потому что
   * Telegram спрашивает о ней, когда запроса в сводке уже нет.
   */
  release(toolUseId: string, by?: ReleasedBy): boolean {
    // Сессия в вехе — след одного вопроса читается по сессии от регистрации до отпускания.
    // Берётся до `settle`: ждущий хук забирает запись прямо в нём.
    const sessionId = this.asks.get(toolUseId)?.input.sessionId;
    const settled = this.settle(toolUseId, { state: 'released' });
    this.remember(toolUseId, { by: by ?? 'elsewhere', at: this.now() });
    this.traced('released', {
      toolUseId,
      by: by ?? 'elsewhere',
      ...(sessionId ? { sessionId } : {}),
    });
    try {
      this.deps.onReleased?.(toolUseId, by ?? 'elsewhere');
    } catch {
      // Толчок сверки — ускорение, не условие: без него сообщение закроет расписание.
    }
    return settled;
  }

  /** Чем кончился отпущенный запрос; не отпускали (или давно) — `undefined`. */
  endedOf(toolUseId: string): { by: ReleasedBy; at: number } | undefined {
    return (
      this.ended.get(toolUseId) ?? this.proveDecided(toolUseId) ?? this.proveAnswered(toolUseId)
    );
  }

  /**
   * Ждущий запрос, а результат вызова уже в транскрипте: CLI взял ответ окна, а хук погас,
   * не отпустив запрос (CLI вышел, закрыли терминал). Без сверки запись жила бы до
   * `HOOK_SILENT_MS` тишины, и повтор отправки в Telegram прислал бы решённый вопрос.
   * Запрос отпускается «на компьютере», веха `released pc-result`.
   */
  private proveAnswered(toolUseId: string): { by: ReleasedBy; at: number } | undefined {
    const entry = this.asks.get(toolUseId);
    if (!entry || entry.outcome || !this.deps.resultOf) return undefined;
    let seen: ToolResultSeen | null | undefined;
    try {
      seen = this.deps.resultOf({
        sessionId: entry.input.sessionId,
        toolUseId,
        ...(entry.input.agentId ? { agentId: entry.input.agentId } : {}),
      });
    } catch {
      return undefined;
    }
    if (!seen) return undefined;
    this.settle(toolUseId, { state: 'released' });
    const end = { by: 'pc' as const, at: this.now() };
    this.remember(toolUseId, end);
    this.traced('released', { toolUseId, by: 'pc-result', sessionId: entry.input.sessionId });
    return end;
  }

  private remember(toolUseId: string, end: { by: ReleasedBy; at: number }): void {
    this.ended.delete(toolUseId);
    this.ended.set(toolUseId, end);
    while (this.ended.size > ENDED_KEEP) {
      const oldest = this.ended.keys().next().value;
      if (oldest === undefined) break;
      this.ended.delete(oldest);
    }
  }

  /**
   * Решение телефона сверено с транскриптом: CLI применил ответ окна — запрос
   * кончился «на компьютере», и сообщение Telegram назовёт это вместо решения
   * телефона. Применил телефонное или не видно и уже не будет — запись уходит.
   */
  private proveDecided(toolUseId: string): { by: ReleasedBy; at: number } | undefined {
    const decided = this.decided.get(toolUseId);
    if (!decided) return undefined;
    const now = this.now();
    let seen: ToolResultSeen | null | undefined;
    try {
      seen = this.deps.resultOf?.(decided);
    } catch {
      seen = undefined;
    }
    const lost = decisionLost(decided.phone, seen, now - decided.at);
    if (lost === undefined && now - decided.at < DECIDED_KEEP_MS) return undefined;
    this.decided.delete(toolUseId);
    if (!lost) return undefined;
    const end = { by: 'pc' as const, at: now };
    this.remember(toolUseId, end);
    this.traced('released', { toolUseId, by: 'pc-won', sessionId: decided.sessionId });
    return end;
  }

  /** Ждёт ли запрос решения с телефона — тогда на него можно ответить. */
  isPending(toolUseId: string): boolean {
    this.sweep();
    const entry = this.asks.get(toolUseId);
    return Boolean(entry && !entry.outcome);
  }

  /** Все ждущие запросы — сводка раскладывает их по чатам. */
  pending(): OutsidePending[] {
    this.sweep();
    return [...this.asks.values()]
      .filter((entry) => !entry.outcome)
      .map((entry) => ({ ...entry.input, askedAt: entry.askedAt }));
  }

  /**
   * Сообщение с телефона в ход сессии — ждёт ближайшего шага. Повтор метки `clientId`
   * (телефон потерял ответ) отдаёт уже поставленное сообщение: `duplicate` — оно не новое.
   */
  queue(sessionId: string, text: string, clientId?: string): Message & { duplicate?: true } {
    this.sweep();
    if (clientId) {
      const seen = (this.messages.get(sessionId) ?? []).find(
        (message) => message.clientId === clientId,
      );
      if (seen) return { ...seen, duplicate: true };
    }
    this.counter += 1;
    const message: Message = {
      id: `m${this.now()}-${this.counter}`,
      text,
      queuedAt: this.now(),
      ...(clientId ? { clientId } : {}),
    };
    this.messages.set(sessionId, [...(this.messages.get(sessionId) ?? []), message]);
    this.flagFile(relayFlagName(sessionId), 'write');
    return message;
  }

  /**
   * Хук после шага или в конце хода забирает недоставленное. Сам вызов —
   * знак, что хуки в этой сессии работают.
   */
  takeMessages(sessionId: string): string[] {
    this.sweep();
    this.hookedAt.set(sessionId, this.now());
    const fresh = (this.messages.get(sessionId) ?? []).filter(
      (message) => message.deliveredAt === undefined,
    );
    for (const message of fresh) message.deliveredAt = this.now();
    this.flagFile(relayFlagName(sessionId), 'remove');
    return fresh.map((message) => message.text);
  }

  /** Сообщения сессии со статусом — для ленты телефона. */
  listMessages(sessionId: string): { messages: Message[]; hooked: boolean } {
    this.sweep();
    return {
      messages: [...(this.messages.get(sessionId) ?? [])],
      hooked: this.hookedAt.has(sessionId),
    };
  }

  private settle(toolUseId: string, outcome: Outcome): boolean {
    this.sweep();
    const entry = this.asks.get(toolUseId);
    if (!entry || entry.outcome) return false;
    entry.outcome = outcome;
    this.summarizeWatch(toolUseId);
    for (const waiter of [...entry.waiters]) waiter(outcome);
    return true;
  }

  private take(toolUseId: string, outcome: Outcome): OutsideWait {
    this.asks.delete(toolUseId);
    return outcome;
  }

  /** Хук, умерший вместе с окном, не придёт: ни старое, ни брошенное не копится. */
  private sweep(): void {
    const now = this.now();
    for (const [id, entry] of this.asks) {
      const silent = entry.waiters.size === 0 && entry.seenAt < now - HOOK_SILENT_MS;
      if (entry.askedAt < now - RELAY_MAX_MS || silent) this.asks.delete(id);
    }
    for (const [sessionId, list] of this.messages) {
      const kept = list.filter((message) =>
        message.deliveredAt !== undefined
          ? message.deliveredAt >= now - DELIVERED_KEEP_MS
          : message.queuedAt >= now - QUEUED_KEEP_MS,
      );
      if (kept.length > 0) this.messages.set(sessionId, kept);
      else this.messages.delete(sessionId);
    }
    for (const [sessionId, at] of this.hookedAt) {
      if (at < now - QUEUED_KEEP_MS) this.hookedAt.delete(sessionId);
    }
  }
}
