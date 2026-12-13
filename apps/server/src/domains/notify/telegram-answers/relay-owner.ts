/**
 * Кто шлёт вопрос хука панели, когда рядом стоит свой мост агента в Telegram (хук
 * `PermissionRequest` в настройках Claude Code). Мост решает один раз, в момент вопроса:
 * `GET /api/outside/relay` ответил `enabled` — молчит, нет (опрос ответов в сбое, сон,
 * отказ отправки) — шлёт сам. Хук панели регистрирует тот же вопрос в ту же секунду, и
 * панель обязана решить так же: пошлёт и она — придёт два сообщения, промолчит при
 * уступившем мосте — ни одного.
 *
 * Что ответил GET, равно `covers()` в тот миг, поэтому сервис пишет каждую смену
 * «покрываю» (`CoverLog`), а вопрос сверяется с отрезком от старта хука панели до его
 * регистрации, с запасом по краям: хуки стартуют параллельно, мост спрашивает сразу, а хук
 * панели регистрирует вызов, только найдя его в транскрипте (до ~10 с). Запас до старта —
 * 1 с: оба хука CLI запускает разом, и смену раньше мост уже видел и решил по ней; шире —
 * панель сочла бы её своей и послала дублем. Запас после регистрации — 3 с. Покрывал
 * хоть миг отрезка — мост мог уступить, шлёт панель (в худшем случае дубль); не покрывал
 * весь отрезок — шлёт мост, панель молчит, если мост это подтвердил (`confirmYield`).
 * Неизвестно (запись потеряна перезапуском,
 * отрезок старше журнала) — шлёт панель: дубль лучше потери.
 */

/** Запас до старта хука: разбег запуска двух хуков, которые CLI запускает разом. */
export const OWNER_LEFT_MS = 1_000;
/** Запас после регистрации: мост мог спросить позже под нагрузкой. */
export const OWNER_WINDOW_MS = 3_000;
/**
 * Старт хука неизвестен (хук прежней версии) — отрезок начинается раньше регистрации на
 * столько, сколько хук ищет вызов в транскрипте (`FIND_MS` хука): мост спросил в миг старта.
 */
export const FIND_BACK_MS = 10_000;

const KEEP = 64;

export class CoverLog {
  private readonly entries: { at: number; on: boolean }[] = [];

  /** Текущее значение `covers()`; пишется только смена. */
  note(at: number, on: boolean): void {
    if (this.entries.at(-1)?.on === on) return;
    this.entries.push({ at, on });
    if (this.entries.length > KEEP) this.entries.splice(0, this.entries.length - KEEP);
  }

  /** Покрывал ли опрос хоть один миг отрезка `[from, to]`; начало отрезка до журнала — да. */
  anyBetween(from: number, to: number): boolean {
    const first = this.entries[0];
    if (!first || first.at > from) return true;
    let on = first.on;
    for (const entry of this.entries) {
      if (entry.at <= from) on = entry.on;
      else if (entry.at <= to && entry.on) return true;
    }
    return on;
  }
}

export type RelayOwner = 'panel' | 'wait' | 'bridge';

export interface RelayOwnerInput {
  /** Регистрация вызова хуком панели. */
  askedAt: number;
  /** Старт процесса хука — миг, когда мост спрашивал панель; не прислан — неизвестен. */
  startedAt?: number;
  now: number;
  /** Хук регистрировал вызов заново: панель перезапускалась, что видел мост, ей неизвестно. */
  reclaimed: boolean;
  /** Мост стоит и правда может писать (`bridgeCanSend`); нет — шлёт только панель. */
  bridgeSends: boolean;
  covered: (from: number, to: number) => boolean;
  windowMs?: number;
}

/**
 * Срок подтверждения уступки от регистрации вызова. Мост решает и по своей сессии (её
 * окружение с `CLAUDE_TG_RELAY=0`, вопрос без вариантов, нет секретов в её окружении) — панели
 * это не видно, и «мост шлёт» по журналу — только обещание. Прислав вопрос, мост ждёт тот же
 * вызов через `/wait` без пометки хука панели (`OutsideRelay.bridgeWatched`); нет этого к
 * сроку — вопрос шлёт панель. Мост доходит до слежки за: свой старт (не позже старта хука
 * панели, то есть до регистрации) + `GET /api/outside/relay` (до 0,8 с) + отправка вопроса в
 * Telegram (до 8 с на запрос) + поиск вызова в транскрипте (проход раз в 1,5 с; хук панели
 * регистрирует вызов, уже найдя его там же). 12 с покрывают отправку, упёршуюся в свои 8 с,
 * с запасом на запуск node; обычно слежка приходит за 1–3 с. Опоздавшая слежка даёт дубль,
 * не тишину.
 */
export const BRIDGE_CONFIRM_MS = 12_000;

/**
 * Уступка мосту в силе только со слежкой моста за вызовом: есть — шлёт мост; нет и срок не
 * вышел — ждать; вышел — шлёт панель (мост вопрос пропустил).
 */
export function confirmYield(input: {
  askedAt: number;
  now: number;
  watched: boolean;
}): RelayOwner {
  if (input.watched) return 'bridge';
  return input.now < input.askedAt + BRIDGE_CONFIRM_MS ? 'wait' : 'panel';
}

/** `wait` — отрезок ещё не кончился, а покрытия в нём пока не было. */
export function relayOwner(input: RelayOwnerInput): RelayOwner {
  if (input.reclaimed || !input.bridgeSends) return 'panel';
  const window = input.windowMs ?? OWNER_WINDOW_MS;
  const start = Math.min(input.askedAt, input.startedAt ?? input.askedAt - FIND_BACK_MS);
  const end = input.askedAt + window;
  if (input.covered(start - OWNER_LEFT_MS, Math.min(input.now, end))) return 'panel';
  return input.now < end ? 'wait' : 'bridge';
}
