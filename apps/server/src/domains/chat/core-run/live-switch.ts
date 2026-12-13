import type { JournalLine } from '@agentdeck/contracts/core/journal';
import type { ChatEvent } from '../chat-events.ts';
import {
  liveSwitchNotice,
  pendingSwitchNotice,
  type LiveSwitchOutcome,
  type TurnWords,
} from './model-words.ts';

/** Сигнал ядра об исходе смены модели идущей сессии (`conductor/run/model-switch.ts`). */
const MODEL_SWITCH_SIGNAL = 'model-switch';

/** Сколько конец хода ждёт исхода смены: CLI отвечает за 10 с (`SET_MODEL_TIMEOUT_MS`), плюс круг ядра. */
export const SWITCH_WAIT_MS = 20_000;

/**
 * Сколько конец хода ждёт исхода смены ПРОШЛОГО прогона. Исход обычно приходит сразу за концом хода;
 * нет его — смену держит открытый инструмент (фоновая команда, вопрос разрешения), и полный срок на
 * каждом ходе лишь задерживал бы «готово». Отметка остаётся, исход поставит следующий прогон.
 */
export const FOLLOW_UP_WAIT_MS = 2_000;

interface SwitchDetail {
  overrideSeq: number;
  ok: boolean;
  model: string | null;
  reason: string | null;
}

function detailOf(raw: unknown): SwitchDetail | null {
  if (typeof raw !== 'string') return null;
  try {
    const d = JSON.parse(raw) as Partial<SwitchDetail> | null;
    if (!d || typeof d.overrideSeq !== 'number' || typeof d.ok !== 'boolean') return null;
    return {
      overrideSeq: d.overrideSeq,
      ok: d.ok,
      model: typeof d.model === 'string' && d.model ? d.model : null,
      reason: typeof d.reason === 'string' && d.reason ? d.reason : null,
    };
  } catch {
    return null;
  }
}

/** Строка журнала, которую читает смена: правка модели или сигнал её исхода. */
export function isSwitchLine(line: JournalLine): boolean {
  if (line.kind === 'override.set') return true;
  return (
    line.kind === 'signal' && (line.data as { signal?: unknown }).signal === MODEL_SWITCH_SIGNAL
  );
}

export interface LiveSwitchHooks {
  /**
   * Продолжение прошлого прогона: исход смены, не пришедший к концу его ожидания. Срок без исхода
   * молчит — заметка «ещё ждёт» уже стоит в ленте; исход — заметкой этого прогона.
   */
  quiet?: boolean;
  /** Срок вышел без исхода — смена ещё ждёт (её подхватит следующий прогон разговора). */
  onPending?: () => void;
  /** Исход пришёл и заметка поставлена. */
  onOutcome?: () => void;
}

/**
 * Исход модели из слов в живом разговоре (фаза N, раунд 2). `set-model` ядро записало строкой
 * `override.set` с id команды панели; в конце хода ядро шлёт модель CLI (`set_model`) и пишет сигнал
 * `model-switch` с seq этой правки. Сигнал с `overrideSeq` не младше нашей правки — наш исход
 * (позднейшая правка тоже решает за нашу: CLI берёт последнюю). Удача — заметка «со следующего
 * хода отвечает X»; отказ CLI или маршрут, который на ходу модель не меняет, — заметка «её возьмёт
 * следующая задача» с причиной. Исхода нет к сроку — у ядра срока нет (смену держит открытый
 * инструмент или невиденный конец хода): заметка «ещё ждёт», исход придёт в следующем ходе.
 * Заметка исхода одна.
 */
export class LiveModelSwitch {
  private overrideSeq: number | null = null;
  private done = false;
  private wake: (() => void) | null = null;
  private readonly cmdId: string;
  private readonly said: Pick<TurnWords, 'model' | 'phrase'>;
  private readonly emit: (event: ChatEvent) => void;
  private readonly hooks: LiveSwitchHooks;

  constructor(
    cmdId: string,
    said: Pick<TurnWords, 'model' | 'phrase'>,
    emit: (event: ChatEvent) => void,
    hooks: LiveSwitchHooks = {},
  ) {
    this.cmdId = cmdId;
    this.said = said;
    this.emit = emit;
    this.hooks = hooks;
  }

  get settled(): boolean {
    return this.done;
  }

  /** Строка журнала задачи (повтор с начала тоже): правка этой команды, затем её исход. */
  note(line: JournalLine): void {
    if (this.done) return;
    if (line.kind === 'override.set') {
      const d = line.data as { cmdId?: unknown; field?: unknown };
      if (d.cmdId === this.cmdId && d.field === 'model') this.overrideSeq = line.seq;
      return;
    }
    if (line.kind !== 'signal' || this.overrideSeq === null) return;
    const d = line.data as { signal?: unknown; detail?: unknown };
    if (d.signal !== MODEL_SWITCH_SIGNAL) return;
    const detail = detailOf(d.detail);
    if (!detail || detail.overrideSeq < this.overrideSeq) return;
    this.finish(
      detail.ok && detail.model
        ? { ok: true, model: detail.model }
        : { ok: false, reason: detail.reason ?? 'the core named no reason' },
    );
  }

  /**
   * Конец хода: исхода ещё нет — ждать его не дольше `ms`; «Остановить» снимает ожидание молча.
   * Срок вышел — заметка «смена ещё ждёт» (в тихом режиме — ничего), исход придёт в следующем ходе.
   */
  async settle(ms: number, signal: AbortSignal): Promise<void> {
    if (this.done || signal.aborted) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, ms);
      const wake = (): void => {
        clearTimeout(timer);
        resolve();
      };
      this.wake = wake;
      signal.addEventListener('abort', wake, { once: true });
    });
    this.wake = null;
    if (this.done || signal.aborted || this.hooks.quiet) return;
    this.done = true;
    this.emit(pendingSwitchNotice(this.said));
    this.hooks.onPending?.();
  }

  private finish(outcome: LiveSwitchOutcome): void {
    this.done = true;
    this.emit(liveSwitchNotice(this.said, outcome));
    this.hooks.onOutcome?.();
    this.wake?.();
  }
}
