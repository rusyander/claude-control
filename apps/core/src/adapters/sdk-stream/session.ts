import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import {
  attachSession,
  InputRefused,
  type AttachOutcome,
  type HostConnection,
} from '../../session-host/client.ts';
import { sessionFile, type ExitRecord } from '../../session-host/protocol.ts';
import { readArtifact, readLines } from '../launcher/session-io.ts';
import type { SendImage } from '@agentdeck/contracts/core/ask';
import type {
  AdapterErrorCode,
  AdapterEvent,
  SetModelOutcome,
  TurnUsage,
} from '../adapter.types.ts';
import { SdkNormaliser, type ControlReply, type SdkRule } from './normalise.ts';
import { appendIoRecord, readIoRecord } from './io-record.ts';
import { SDK_PERMIT_CODEC } from './permit-codec.ts';

/**
 * Насос сессии `stream-json`, которым владеет хэндл: читает stdout.log хоста от смещения
 * (повтор после переподключения точен до байта), кормит разборщик и отдаёт события одному
 * потребителю; отправки ставит в очередь и выпускает по правилу переходника — за ходом,
 * начатым CLI, не шлёт никогда, без эха — только в простое и по одной (03).
 */

export interface SdkSessionOptions {
  pollMs?: number;
  /** Смещение stdout.log, с которого читать (после перезапуска ядра). */
  fromOffset?: number;
  /**
   * Кто отвечает на вопрос о праве строкой протокола (`can_use_tool`): `core` — событие
   * `permit.request` и ответ `answerControl`; `refuse` (по умолчанию) — отказ сразу, без
   * ожидания срока CLI (fail-closed).
   */
  permit?: 'core' | 'refuse';
  /**
   * Тело управляющего `initialize`, которое уходит ПЕРВОЙ строкой stdin: без него CLI с
   * вопросом о праве строкой протокола работает в «прямом» режиме и на вопросе висит молча.
   */
  initialize?: Record<string, unknown>;
  /**
   * Насос прежнего ядра восстанавливается (01 §Sessions at core death, P89): stdout.log
   * разбирается с начала с ожиданиями ходов из `core-io.jsonl` на прежних местах, события
   * истории идут первыми (`replayed` — сколько), отвеченные управляющие запросы не задаются
   * снова, неподтверждённые отправки уходят тем же cmdId.
   */
  resume?: boolean;
  /**
   * Повтор подключения к хосту для отправки — свежей и прежнего ядра (D4): сколько попыток всего,
   * пауза перед второй (дальше вдвое), срок одного подключения и срок подтверждения одной записи.
   * По умолчанию — `SEND_CONNECT_TRIES`, `SEND_CONNECT_GAP_MS`, `SEND_CONNECT_TIMEOUT_MS` и
   * `HOST_ACK_TIMEOUT_MS`.
   */
  sendConnect?: { tries?: number; gapMs?: number; timeoutMs?: number; ackTimeoutMs?: number };
}

/**
 * Попыток подключения на одну отправку. Ответ hello хоста ждётся 5 с (`attachSession`), а
 * остановки цикла событий ядра под нагрузкой доходили до 9–17 с (прогон 20.11, D4): одна неудача —
 * не довод, что сеанс мёртв. Пять попыток с паузами 2+4+8+16 с покрывают такую полосу остановок.
 */
export const SEND_CONNECT_TRIES = 5;
export const SEND_CONNECT_GAP_MS = 2_000;
/**
 * Срок одного подключения к хосту. Свой срок есть только у hello (5 с); проба жизни хоста и
 * открытие канала до него ничем не ограничены, и повисшее подключение держало отправку (а с ней
 * шаг) вечно — ни отказа, ни повтора (D4). Обычное подключение — миллисекунды; 30 с не спутают
 * его с остановкой цикла событий (до 17 с в прогоне 20.11). Срок вышел — неудача, как отказ hello.
 */
export const SEND_CONNECT_TIMEOUT_MS = 30_000;

/** Сеанс не прикрепился: `state` — исход `attachSession` (`lost`/`exited` доказаны, `unknown` — нет). */
class NotLive extends Error {
  readonly state: string;
  constructor(state: string, reason?: string) {
    super(`session not live: ${state}${reason ? ` (${reason})` : ''}`);
    this.state = state;
  }
}

/** Повтор подключения имеет смысл, пока конец сеанса не доказан. */
const retriable = (error: Error): boolean =>
  !(error instanceof NotLive && (error.state === 'lost' || error.state === 'exited'));

/** Id управляющего `initialize` сеанса: хост не пишет повтор той же команды (перезапуск ядра). */
const INITIALIZE_ID = 'initialize';

/** Подтип управляющего запроса «можно ли инструмент» — общий для CLI формата SDK. */
const CAN_USE_TOOL = 'can_use_tool';

/** Подтип нашего запроса смены модели (`SDKControlSetModelRequest`, Agent SDK 0.3.325). */
const SET_MODEL = 'set_model';

/**
 * Срок ответа CLI на `set_model`. Claude Code 2.1.322 отвечает из обработчика stdin без запроса к
 * модели — миллисекунды; десять секунд покрывают медленный диск и занятый цикл событий CLI.
 */
export const SET_MODEL_TIMEOUT_MS = 10_000;

/** Ответ на управляющий запрос формата SDK: конверт общий, тело — решение. */
export function sdkControlResponse(requestId: string, reply: unknown): string {
  return `${JSON.stringify({
    type: 'control_response',
    response: { subtype: 'success', request_id: requestId, response: reply },
  })}\n`;
}

export function sdkControlError(requestId: string, error: string): string {
  return `${JSON.stringify({
    type: 'control_response',
    response: { subtype: 'error', request_id: requestId, error },
  })}\n`;
}

interface QueuedSend {
  cmdId: string;
  uuid: string;
  data: string;
  done: (outcome: { dup: boolean }) => void;
  fail: (error: Error) => void;
  /** Неудачных подключений этой отправки (D4). */
  tries?: number;
  /** Не раньше этого `Date.now()` — следующая попытка подключения. */
  retryAt?: number;
  /** Свежая отправка, чья запись оборвалась и пошла путём повтора (`resend`): ей есть кому отказать. */
  fresh?: boolean;
}

const reasonText = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Сообщение пользователя формата SDK — одинаково у обоих CLI на `--input-format stream-json`.
 * Картинки — блоками `image` (base64) после текста: текст первым блоком читают разборы отправки.
 */
export function sdkUserLine(text: string, uuid: string, images: readonly SendImage[] = []): string {
  const blocks = images.map((image) => ({
    type: 'image',
    source: {
      type: 'base64',
      media_type: image.mediaType,
      data: readFileSync(image.path).toString('base64'),
    },
  }));
  return `${JSON.stringify({
    type: 'user',
    uuid,
    session_id: '',
    parent_tool_use_id: null,
    message: { role: 'user', content: [{ type: 'text', text }, ...blocks] },
  })}\n`;
}

export class SdkSession {
  readonly dir: string;
  private readonly normaliser: SdkNormaliser;
  private readonly rule: SdkRule;
  private readonly options: SdkSessionOptions;
  private offset: number;
  private readonly buffer: AdapterEvent[] = [];
  private readonly queue: QueuedSend[] = [];
  private readonly sends = new Map<string, Promise<{ dup: boolean }>>();
  private connection: HostConnection | null = null;
  private connecting: Promise<HostConnection> | null = null;
  private stopping = false;
  private wake: (() => void) | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private finished = false;
  private closed = false;
  private flushing = false;
  private ticking = false;
  private rerun = false;
  private initPending: boolean;
  private readonly errorCodes = new Set<AdapterErrorCode>();
  /** Управляющие запросы, ответ на которые хост подтвердил (этим ядром или прежним). */
  private readonly answered = new Set<string>();
  /** Отправки прежнего ядра без подтверждения хоста: уходят первыми, тем же cmdId. */
  private readonly resend: QueuedSend[] = [];
  private replayedCount = 0;
  private lastTickError: string | undefined;
  /** Наши управляющие запросы, ждущие ответа CLI (`set_model`), по id запроса. */
  private readonly waiters = new Map<string, (reply: ControlReply) => void>();

  constructor(dir: string, rule: SdkRule, options: SdkSessionOptions = {}) {
    this.dir = dir;
    this.rule = rule;
    this.normaliser = new SdkNormaliser(rule);
    this.options = options;
    this.offset = options.fromOffset ?? 0;
    if (options.resume) this.restore();
    this.initPending = options.initialize !== undefined && !this.answered.has(INITIALIZE_ID);
    this.schedule(0);
  }

  get position(): number {
    return this.offset;
  }

  /** Сколько первых событий потока — история, восстановленная из stdout.log (`resume`). */
  get replayed(): number {
    return this.replayedCount;
  }

  /** Канал хоста, уже открытый тем, кто прикреплял сеанс: второе подключение сбросило бы его. */
  adopt(connection: HostConnection): void {
    if (this.connection || this.closed || this.finished) connection.close();
    else this.connection = connection;
  }

  private restore(): void {
    const record = readIoRecord(this.dir);
    for (const id of record.controls) this.answered.add(id);
    const sends = [...record.sends].sort((a, b) => a.at - b.at);
    let next = 0;
    const expectUpTo = (offset: number): void => {
      for (; next < sends.length && sends[next]!.at <= offset; next += 1) {
        this.normaliser.expect(sends[next]!.cmdId, sends[next]!.uuid);
      }
    };
    let offset = 0;
    for (;;) {
      const read = readLines(this.dir, 'stdout', offset);
      if (read.lines.length === 0) break;
      read.lines.forEach((line, i) => {
        // Ожидание встаёт ровно туда, где прежний насос его поставил: перед строкой с его места.
        expectUpTo(i === 0 ? offset : read.ends[i - 1]!);
        if (line.trim()) this.emit(this.normaliser.push(line));
      });
      this.emitOversize(read.oversize);
      offset = read.next;
    }
    expectUpTo(Number.POSITIVE_INFINITY);
    this.offset = offset;
    this.replayedCount = this.buffer.length;
    for (const send of record.sends) {
      if (send.acked) {
        this.sends.set(send.cmdId, Promise.resolve({ dup: false }));
        continue;
      }
      const promise = new Promise<{ dup: boolean }>((done, fail) => {
        this.resend.push({ cmdId: send.cmdId, uuid: send.uuid, data: send.data, done, fail });
      });
      // Отказ повтора виден тому, кто спросит этот cmdId; иначе он не должен ронять процесс.
      promise.catch(() => undefined);
      this.sends.set(send.cmdId, promise);
    }
  }

  get conversationId(): string | null {
    return this.normaliser.conversationId;
  }

  usage(): TurnUsage[] {
    return this.normaliser.usage();
  }

  /** Идемпотентна по cmdId: повтор отдаёт исход первой отправки с `dup: true`. */
  send(cmdId: string, text: string, images: readonly SendImage[] = []): Promise<{ dup: boolean }> {
    const known = this.sends.get(cmdId);
    if (known) return known.then(() => ({ dup: true }));
    if (this.finished) return Promise.reject(new Error('session ended'));
    // Закрытый насос больше не тактует: отправка в очереди не ушла бы и не отказала никогда.
    if (this.closed) return Promise.reject(new Error('session closed'));
    if (this.stopping) return Promise.reject(new Error('session stopping'));
    const uuid = UUID.test(cmdId) ? cmdId : randomUUID();
    const promise = new Promise<{ dup: boolean }>((done, fail) => {
      this.queue.push({ cmdId, uuid, data: sdkUserLine(text, uuid, images), done, fail });
    });
    this.sends.set(cmdId, promise);
    this.schedule(0);
    return promise;
  }

  async *events(): AsyncGenerator<AdapterEvent> {
    for (;;) {
      const next = this.buffer.shift();
      if (next) {
        yield next;
        continue;
      }
      if (this.finished || this.closed) return;
      await new Promise<void>((resolve) => {
        this.wake = resolve;
      });
    }
  }

  close(): void {
    this.closed = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    for (const pending of this.drainQueued()) pending.fail(new Error('session closed'));
    this.dropWaiters('session closed');
    this.connection?.close();
    this.connection = null;
    this.notify();
  }

  private drainQueued(): QueuedSend[] {
    return [...this.resend.splice(0), ...this.queue.splice(0)];
  }

  private notify(): void {
    const wake = this.wake;
    this.wake = null;
    wake?.();
  }

  private schedule(ms: number): void {
    if (this.closed || this.finished) return;
    // Идущий такт перечитает сам: два такта разом прочли бы одно смещение дважды.
    if (this.ticking) {
      this.rerun = true;
      return;
    }
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(
      () => void this.tick().catch((error: unknown) => this.tickFailed(error)),
      ms,
    );
  }

  /**
   * Такт упал (чтение вывода, разборщик, сопоставление): необработанный отказ уронил бы ядро, а
   * насос встал бы навсегда (core-s2 F-42). Сбой называется событием (одна причина — один раз),
   * следующий такт идёт по расписанию.
   */
  private tickFailed(error: unknown): void {
    this.ticking = false;
    this.reportPumpError(error);
    this.schedule(this.options.pollMs ?? 50);
  }

  private reportPumpError(error: unknown): void {
    const reason = reasonText(error);
    if (reason !== this.lastTickError) {
      this.lastTickError = reason;
      this.emit([{ type: 'error', code: 'protocol', detail: `session pump: ${reason}` }]);
    }
  }

  /**
   * Запуск отправок, не дожидаясь их: идущая отправка (`flushing`) второй не запускается, а её сбой
   * называется так же, как сбой такта, но расписание такта не трогает.
   */
  private pumpSends(): void {
    if (this.flushing) return;
    void this.flushSends().catch((error: unknown) => this.reportPumpError(error));
  }

  private emit(events: AdapterEvent[]): void {
    if (events.length === 0) return;
    for (const event of events) if (event.type === 'error') this.errorCodes.add(event.code);
    this.buffer.push(...events);
    this.notify();
  }

  /** Строка вывода сверх потолка пропущена читателем — это названная ошибка потока, не тишина. */
  private emitOversize(sizes: number[] | undefined): void {
    for (const bytes of sizes ?? []) {
      this.emit([
        {
          type: 'error',
          code: 'protocol',
          detail: `stdout line of ${bytes} bytes over the line cap, skipped`,
        },
      ]);
    }
  }

  private canSend(): boolean {
    if (this.normaliser.cliBusy) return false;
    // Без эха ход не узнать иначе как следующим: по одной и только в простое.
    if (!this.rule.echo) return !this.normaliser.busy && this.normaliser.waiting === 0;
    return true;
  }

  /**
   * Подключение к хосту — одно на сеанс: хост держит одного клиента и новое подключение
   * сбрасывает прежнее, поэтому два параллельных подключения насоса отняли бы канал друг у друга.
   */
  private connect(): Promise<HostConnection> {
    if (this.stopping) return Promise.reject(new Error('session stopping'));
    // Канал, закрытый с той стороны, не отдаётся: отправка на нём упала бы без повода.
    if (this.connection?.isGone) this.dropConnection();
    if (this.connection) return Promise.resolve(this.connection);
    this.connecting ??= (async () => {
      const attached = await this.attachWithin(
        this.options.sendConnect?.timeoutMs ?? SEND_CONNECT_TIMEOUT_MS,
      );
      if (attached.state !== 'live')
        throw new NotLive(attached.state, 'reason' in attached ? attached.reason : undefined);
      // Сессию закрыли или она кончилась, пока шло подключение: канал не берётся и закрывается —
      // иначе он донёс бы до CLI отправку, которой закрытие уже отказало, и держал бы место
      // единственного клиента хоста за мёртвой сессией (F-14).
      if (this.closed || this.finished) {
        attached.session.close();
        throw new Error(this.closed ? 'session closed' : 'session ended');
      }
      this.connection = attached.session;
      return attached.session;
    })().finally(() => {
      this.connecting = null;
    });
    return this.connecting;
  }

  /**
   * Подключение с общим сроком (D4): повисшее — неудача `unknown`, повтор решает зовущий. Поздний
   * канал опоздавшего подключения закрывается: насос его уже не ждёт, а взять его в работу значило
   * бы держать два подключения к хосту одного клиента.
   */
  private async attachWithin(timeoutMs: number): Promise<AttachOutcome> {
    const ackTimeoutMs = this.options.sendConnect?.ackTimeoutMs;
    const attach = attachSession(this.dir, ackTimeoutMs === undefined ? {} : { ackTimeoutMs });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<'late'>((resolve) => {
      timer = setTimeout(() => resolve('late'), timeoutMs);
    });
    try {
      const got = await Promise.race([attach, late]);
      if (got !== 'late') return got;
      attach.then(
        (outcome) => {
          if (outcome.state !== 'live') return;
          outcome.session.close();
          // Кого из двух хост держит, по опоздавшему каналу не узнать: его приветствие приходит
          // раньше закрытия с той стороны, и к этой точке `isGone` у него всегда `false` (F-44).
          // Решает только состояние своего канала: хост сбросил его ради опоздавшего (F-04) — он
          // закрыт; закрытие ещё не дошло — первая запись упадёт, повтор подключится заново.
          if (this.connection?.isGone) this.dropConnection();
        },
        () => undefined,
      );
      return { state: 'unknown', reason: `host connect timed out after ${timeoutMs} ms` };
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Неудача подключения или записи отправки (D4) — не отказ: отправка остаётся первой в своей
   * очереди и ждёт повтора с паузой, ограниченно. Ответ `true` — ждать; `false` — повторов больше
   * нет, отправка снята с очереди и отказала: отказ доходит до дирижёра.
   */
  private sendFailed(
    list: QueuedSend[],
    next: QueuedSend,
    error: unknown,
    what: 'connect' | 'write',
  ): boolean {
    const failed = error instanceof Error ? error : new Error(String(error));
    next.tries = (next.tries ?? 0) + 1;
    const tries = this.options.sendConnect?.tries ?? SEND_CONNECT_TRIES;
    const gapMs = this.options.sendConnect?.gapMs ?? SEND_CONNECT_GAP_MS;
    if (next.tries < tries && retriable(failed) && !this.stopping) {
      next.retryAt = Date.now() + gapMs * 2 ** (next.tries - 1);
      return true;
    }
    list.shift();
    next.fail(new Error(`${failed.message}; ${what} attempt ${next.tries}/${tries}`));
    return false;
  }

  /**
   * Началась остановка: канал хоста забирает команда `stop`. Насос больше не подключается —
   * иначе он сбросил бы её подключение посреди остановки, — но дочитывает вывод до выхода CLI.
   * Отправки в очереди отказываются; ответ о праве после этого не уходит.
   */
  async quiesce(): Promise<void> {
    this.stopping = true;
    for (const pending of this.drainQueued()) pending.fail(new Error('session stopping'));
    await this.connecting?.catch(() => undefined);
    this.connection?.close();
    this.connection = null;
  }

  /**
   * Ответ на управляющий запрос CLI — мимо очереди отправок: CLI стоит посреди хода и ждёт
   * именно его. Идемпотентен по id запроса (хост повтор той же команды не пишет).
   */
  async answerControl(requestId: string, reply: unknown): Promise<void> {
    await this.writeControl(requestId, sdkControlResponse(requestId, reply));
  }

  /**
   * Смена модели между ходами (`control_request` `set_model`, форма — `SDKControlSetModelRequest`
   * Agent SDK; CLI отвечает `control_response` с тем же id). Мимо очереди отправок, как ответ о
   * праве: зовущий шлёт её в конце хода, до следующего слова. Ответ ждём до `timeoutMs`: тишина —
   * отказ, модель CLI не менялась (или неизвестна), и следующий ход её не обещает.
   */
  async setModel(
    requestId: string,
    model: string,
    timeoutMs = SET_MODEL_TIMEOUT_MS,
  ): Promise<SetModelOutcome> {
    if (this.finished || this.closed || this.stopping)
      return { ok: false, reason: 'session ended' };
    let settle: (reply: ControlReply) => void = () => undefined;
    // Ждущий — до записи: ответ CLI может прочесть такт раньше, чем хост подтвердит запись.
    const reply = new Promise<ControlReply>((resolve) => {
      const timer = setTimeout(
        () => settle({ requestId, ok: false, error: `no answer in ${timeoutMs} ms` }),
        timeoutMs,
      );
      timer.unref?.();
      settle = (got) => {
        clearTimeout(timer);
        this.waiters.delete(requestId);
        resolve(got);
      };
      this.waiters.set(requestId, settle);
    });
    try {
      await this.writeControl(
        requestId,
        `${JSON.stringify({
          type: 'control_request',
          request_id: requestId,
          request: { subtype: SET_MODEL, model },
        })}\n`,
      );
    } catch (error) {
      settle({ requestId, ok: false, error: `not written: ${reasonText(error)}` });
    }
    this.schedule(0);
    const got = await reply;
    if (!got.ok) return { ok: false, reason: got.error };
    const named = got.response.model;
    return { ok: true, model: typeof named === 'string' && named !== '' ? named : model };
  }

  /** Ждущие ответа на наши запросы получают отказ сразу: сеанс кончился, ответа не будет. */
  private dropWaiters(why: string): void {
    for (const [requestId, settle] of [...this.waiters])
      settle({ requestId, ok: false, error: why });
  }

  private async writeControl(requestId: string, data: string): Promise<void> {
    if (this.finished || this.closed) throw new Error('session ended');
    const connection = await this.connect();
    try {
      await connection.send(`control:${requestId}`, data);
    } catch (error) {
      // Отказ хоста в записи — канал жив, ввод просто не записан (core-s2 F-22).
      if (!(error instanceof InputRefused)) this.dropConnection(connection);
      throw error;
    }
    this.answered.add(requestId);
    this.record({ t: 'control', id: requestId });
  }

  /**
   * Отправка прежнего ядра отказала окончательно (D4). Её ожидание хода снимается — без эха оно
   * держало бы очередь (F-38), — а отказ назван событием потока: дирижёр, который этот cmdId
   * больше не спросит, всё равно его увидит.
   */
  private resendGaveUp(cmdId: string, error: unknown): void {
    this.normaliser.forget(cmdId);
    this.emit([
      {
        type: 'error',
        code: 'protocol',
        detail: `resend ${cmdId} of the previous core not delivered: ${reasonText(error)}`,
      },
    ]);
  }

  /**
   * Повторы отправки из списка `resend` кончились. Свежая отправка (перешла сюда с неудачи записи)
   * отказала сама своему ждущему — события потока ей не нужно, только снять ожидание хода.
   */
  private gaveUp(next: QueuedSend, error: unknown): void {
    if (next.fresh) this.normaliser.forget(next.cmdId);
    else this.resendGaveUp(next.cmdId, error);
  }

  /**
   * Канал хоста больше не годится (обрыв, срок ack, опоздавшее подключение сбросило его на хосте):
   * закрыть и забыть, следующая отправка подключается заново. `failed` — канал, на котором упала
   * запись: если насос уже подключился заново, поздний сбой старого канала новый не закрывает (F-42).
   */
  private dropConnection(failed?: HostConnection): void {
    if (failed && failed !== this.connection) {
      failed.close();
      return;
    }
    this.connection?.close();
    this.connection = null;
  }

  /** Запись ввода после ack: потеря значит лишь повтор, который хост отбросит как дубль. */
  private record(line: Parameters<typeof appendIoRecord>[1]): void {
    try {
      appendIoRecord(this.dir, line);
    } catch {
      /* повтор того же cmdId безопасен */
    }
  }

  private handleControl(): void {
    for (const control of this.normaliser.takeControl()) {
      // История после перезапуска ядра: на этот запрос прежнее ядро уже ответило.
      if (this.answered.has(control.requestId)) continue;
      if (control.subtype !== CAN_USE_TOOL) {
        // Запросы, которых ядро не объявляло (хуки SDK, его MCP), — отказ, не молчание до срока.
        void this.writeControl(
          control.requestId,
          sdkControlError(control.requestId, `unsupported: ${control.subtype}`),
        ).catch(() => undefined);
        continue;
      }
      if (this.options.permit === 'core') {
        this.emit([{ type: 'permit.request', requestId: control.requestId, raw: control.request }]);
        continue;
      }
      const input = control.request.input;
      try {
        const ask = this.rule.mapPermission({
          tool: typeof control.request.tool_name === 'string' ? control.request.tool_name : '',
          input:
            typeof input === 'object' && input !== null ? (input as Record<string, unknown>) : {},
        });
        const toolUseId = control.request.tool_use_id;
        this.emit([
          {
            type: 'ask',
            ask,
            denied: true,
            ...(typeof toolUseId === 'string' && toolUseId !== '' ? { toolUseId } : {}),
          },
        ]);
      } catch (error) {
        // Сопоставление упало — вопрос всё равно получает отказ, а сбой назван (core-s2 F-42).
        this.emit([
          {
            type: 'error',
            code: 'protocol',
            detail: `permission mapping failed: ${reasonText(error)}`,
          },
        ]);
      }
      void this.answerControl(
        control.requestId,
        SDK_PERMIT_CODEC.render({
          allow: false,
          message: 'No permission answerer in this session.',
        }),
      ).catch(() => undefined);
    }
  }

  private async flushSends(): Promise<void> {
    if (this.flushing) return;
    this.flushing = true;
    try {
      if (this.initPending && this.options.initialize) {
        // Не вышло — повтор следующим тактом; сообщения ждут: до него CLI их не так поймёт.
        await this.writeControl(
          INITIALIZE_ID,
          `${JSON.stringify({
            type: 'control_request',
            request_id: INITIALIZE_ID,
            request: this.options.initialize,
          })}\n`,
        ).then(
          () => {
            this.initPending = false;
          },
          () => undefined,
        );
        if (this.initPending) return;
      }
      // Отправки прежнего ядра: их ожидание хода уже стоит на прежнем месте, правило очереди
      // их не держит — хост либо пишет впервые, либо отвечает дублем. Неудача подключения или
      // записи — повтор с паузой, ограниченно, как у свежей отправки (D4): раньше повтор шёл каждым
      // тактом без конца, и отказ не доходил ни до кого.
      while (this.resend.length > 0 && !this.closed) {
        const next = this.resend[0] as QueuedSend;
        if (next.retryAt !== undefined && Date.now() < next.retryAt) return;
        let connection: HostConnection;
        try {
          connection = await this.connect();
        } catch (error) {
          if (this.resend[0] !== next) continue;
          if (this.sendFailed(this.resend, next, error, 'connect')) return;
          this.gaveUp(next, error);
          continue;
        }
        // Список опустошили, пока шло подключение (закрытие, остановка, конец): отказ уже отдан (F-14).
        if (this.closed || this.finished || this.resend[0] !== next) continue;
        try {
          const outcome = await connection.send(next.cmdId, next.data);
          this.resend.shift();
          this.record({ t: 'ack', cmdId: next.cmdId });
          next.done(outcome);
        } catch (error) {
          // Хост отказал в записи (stdin закрыт, CLI вышел): повтор не поможет — отказ виден.
          if (error instanceof InputRefused) {
            this.resend.shift();
            // Как исчерпание повторов: дирижёр, что этот cmdId больше не спросит, отказ всё равно
            // увидит событием потока (F-30); свежая отправка отказала сама своему ждущему.
            this.gaveUp(next, error);
            next.fail(error);
            continue;
          }
          this.dropConnection(connection);
          if (this.resend[0] !== next) continue;
          if (this.sendFailed(this.resend, next, error, 'write')) return;
          this.gaveUp(next, error);
        }
      }
      while (this.queue.length > 0 && this.canSend() && !this.closed) {
        const next = this.queue[0] as QueuedSend;
        if (next.retryAt !== undefined && Date.now() < next.retryAt) return;
        let connection: HostConnection;
        try {
          connection = await this.connect();
        } catch (error) {
          // Неудача подключения — не отказ отправки: она остаётся первой в очереди и ждёт повтора,
          // как отправки прежнего ядра (D4: вводная пропадала с первой неудачи hello). Повторов —
          // ограниченно: последний отказ доходит до дирижёра, и тот снимает сессию.
          // Очередь опустошили, пока шло подключение (закрытие, остановка): отказ уже отдан.
          if (this.queue[0] !== next) continue;
          if (this.sendFailed(this.queue, next, error, 'connect')) return;
          continue;
        }
        // То же после удачного подключения: закрытие уже отказало этой отправке — в CLI её не пишем (F-14).
        if (this.closed || this.finished || this.queue[0] !== next) continue;
        this.queue.shift();
        try {
          // До записи в хост: дошедшая отправка всегда записана, с местом её ожидания хода.
          appendIoRecord(this.dir, {
            t: 'send',
            cmdId: next.cmdId,
            uuid: next.uuid,
            at: this.offset,
            data: next.data,
          });
        } catch (error) {
          next.fail(error instanceof Error ? error : new Error(String(error)));
          continue;
        }
        // Ждём эха до записи: строка эха может прийти раньше, чем ack хоста.
        this.normaliser.expect(next.cmdId, next.uuid);
        try {
          next.done(await connection.send(next.cmdId, next.data));
          this.record({ t: 'ack', cmdId: next.cmdId });
        } catch (error) {
          // Отказ хоста: отправка не дошла до CLI, её ожидание хода снимается — иначе без эха
          // `waiting` не опустеет и насос не отправит больше ничего (F-38).
          if (error instanceof InputRefused) {
            this.normaliser.forget(next.cmdId);
            next.fail(error);
            continue;
          }
          // Обрыв канала или срок ack (F-05, F-12): запись могла дойти (хост держит её и после срока),
          // поэтому неудача — не отказ. Отправка идёт путём отправок прежнего ядра: тот же cmdId новым
          // подключением, хост ответит дублем на записанное; ожидание хода остаётся на месте и
          // снимается только с окончательным отказом.
          this.dropConnection(connection);
          // Сессию закрыли или она кончилась, пока шла запись: очередь уже опустошена и отказала
          // остальным, эта отправка снята с неё раньше записи — отказ ей отдаём здесь, иначе она
          // легла бы в `resend` после опустошения и никто бы её не дождался.
          if (this.closed || this.finished) {
            this.normaliser.forget(next.cmdId);
            next.fail(error instanceof Error ? error : new Error(String(error)));
            continue;
          }
          next.fresh = true;
          this.resend.unshift(next);
          if (this.sendFailed(this.resend, next, error, 'write')) return;
          this.normaliser.forget(next.cmdId);
        }
      }
    } finally {
      this.flushing = false;
    }
  }

  private async tick(): Promise<void> {
    this.timer = null;
    if (this.closed || this.finished) return;
    this.ticking = true;
    this.rerun = false;
    let ended = false;
    try {
      const read = readLines(this.dir, 'stdout', this.offset);
      for (const line of read.lines) {
        if (line.trim()) this.emit(this.normaliser.push(line));
      }
      this.emitOversize(read.oversize);
      this.offset = read.next;
      for (const reply of this.normaliser.takeReplies()) this.waiters.get(reply.requestId)?.(reply);
      this.handleControl();
      // Отправки идут рядом с чтением, не внутри такта: подключение к хосту висит до своего срока
      // (30 с за попытку), и пока такт его ждал, stdout не читался, а остановка не наблюдалась (F-29, F-32).
      this.pumpSends();
      if (read.lines.length === 0 && existsSync(sessionFile(this.dir, 'exit'))) {
        // Хост пишет exit.json после последнего байта вывода: перечитываем, потом кончаем.
        ended = readLines(this.dir, 'stdout', this.offset).lines.length === 0;
      }
    } finally {
      this.ticking = false;
    }
    if (ended) this.finish();
    else this.schedule(this.rerun ? 0 : (this.options.pollMs ?? 50));
  }

  private finish(): void {
    let exit: ExitRecord | null;
    try {
      exit = JSON.parse(readFileSync(sessionFile(this.dir, 'exit'), 'utf8')) as ExitRecord;
    } catch {
      exit = null;
    }
    const stderr = readArtifact(this.dir, 'stderr').text;
    // Тот же отказ уже пришёл строкой потока — выход называется просто выходом.
    const classified = this.rule.classifyError?.(stderr) ?? null;
    const code: AdapterErrorCode =
      classified && !this.errorCodes.has(classified) ? classified : 'exited';
    const detail = exit
      ? `code ${String(exit.code)}${exit.refused ? `, refused: ${exit.refused}` : ''}${exit.unknown ? `, stop unproven: ${exit.unknown}` : ''}${stderr ? `; ${stderr.slice(-400)}` : ''}`
      : 'exit record unreadable';
    // Задачи CLI, чей конец назван только `task_updated`, и ждущие `bg.started` — до конца сеанса.
    this.emit(this.normaliser.flushTasks());
    this.emit([{ type: 'error', code, detail }]);
    this.finished = true;
    for (const pending of this.drainQueued()) pending.fail(new Error('session ended'));
    this.dropWaiters('session ended');
    this.connection?.close();
    this.connection = null;
    this.notify();
  }
}
