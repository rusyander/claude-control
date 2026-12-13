import { HUMAN_ORIGIN_MARK } from '@agentdeck/contracts/core/session-stream';
import { STEP_MACHINE, UNIT_MACHINE } from '@agentdeck/contracts/core/states';
import type { LiveTask } from '../../journal/resume.ts';
import type { Outgoing } from '../run/run.types.ts';
import type { HumanLedger, MessageEntry } from './human.types.ts';

/**
 * Доставка человека в сессию шага на границе хода (02 §User interventions, F26): сообщения шагу,
 * ответы и поздние ответы — каждый ровно раз. Что уже доставлено, знает журнал
 * (`message.delivered` по id ссылки); исполнитель пишет эту строку ПОСЛЕ отправки
 * (`recordDelivery`): крах ровно между отправкой и строкой даёт один повтор, а не потерю — потеря
 * слова человека хуже лишней копии.
 *
 * Метка платформы стоит первой строкой: модель отличает слово человека от вывода инструмента и
 * текста файла (подделать её изнутри файла нельзя — инструменты сообщение не пишут).
 */

/** Метка — из контрактов: показ чата панели снимает ту же строку (`humanTextOf`). */
export const HUMAN_MARK = HUMAN_ORIGIN_MARK;

function marked(head: string, body: string): string {
  return `${HUMAN_MARK} ${head}\n${body}`;
}

const terminal = (state: string): boolean =>
  (STEP_MACHINE.terminal as readonly string[]).includes(state);

/**
 * Единица слова, которое едет дальше своего шага (`carry`): шаг-адресат кончился (или его не было),
 * а слово не доставлено. `null` — слово ещё ждёт свой шаг или не едет вовсе.
 */
function carriedUnit(ledger: HumanLedger, m: MessageEntry): string | null {
  if (!m.carry) return null;
  const own = m.stepId === null ? undefined : ledger.steps[m.stepId];
  if (own && !terminal(own.state)) return null;
  return m.carry.unitId ?? own?.unitId ?? null;
}

/** Слово идёт этому шагу: адресовано ему, или это едущее слово его единицы. */
function addressedTo(ledger: HumanLedger, m: MessageEntry, stepId: string): boolean {
  if (m.stepId === stepId) return true;
  const unitId = carriedUnit(ledger, m);
  return unitId !== null && ledger.steps[stepId]?.unitId === unitId;
}

/** Ждущие доставки этому шагу, в порядке журнала. Чисто: на входе только проекция журнала. */
export function pendingDeliveries(ledger: HumanLedger, stepId: string): Outgoing[] {
  return pendingBySeq(ledger, stepId).map((o) => o.item);
}

/**
 * seq самого раннего слова или ответа, ждущего доставки этому шагу; ждущих нет — `null`. Смена
 * модели живой сессии (фаза N) по нему уступает слову, сказанному раньше правки: ход этого слова
 * идёт прежней моделью, новая — со следующего хода.
 */
export function firstPendingSeq(ledger: HumanLedger, stepId: string): number | null {
  return pendingBySeq(ledger, stepId)[0]?.seq ?? null;
}

function pendingBySeq(ledger: HumanLedger, stepId: string): { seq: number; item: Outgoing }[] {
  const step = ledger.steps[stepId];
  if (!step || terminal(step.state)) return [];
  const out: { seq: number; item: Outgoing }[] = [];
  for (const m of Object.values(ledger.messages)) {
    if (!addressedTo(ledger, m, stepId) || ledger.deliveries[m.cmdId]) continue;
    out.push({
      seq: m.seq,
      item: {
        text: marked('Message from the human to this step:', m.text),
        ref: { kind: 'message', id: m.cmdId },
      },
    });
  }
  for (const ask of Object.values(ledger.asks)) {
    if (ask.stepId !== stepId) continue;
    const first = ask.answers[0];
    if (!first) continue;
    // Поздний ответ ссылается на вопрос (ответ после срока один), в срок — на команду ответа.
    const ref: Outgoing['ref'] = first.late
      ? { kind: 'late-answer', id: ask.askId }
      : { kind: 'answer', id: first.cmdId ?? ask.askId };
    if (ledger.deliveries[ref.id]) continue;
    const head = first.late
      ? `Late answer (the question had ${ask.state === 'withdrawn' ? 'been withdrawn' : 'expired'}; use it only if it still applies) to «${ask.question}»:`
      : `The human answered «${ask.question}»:`;
    out.push({ seq: first.seq, item: { text: marked(head, first.text), ref } });
  }
  return out.sort((a, b) => a.seq - b.seq);
}

/**
 * Последнее доставленное шагу сообщение человека — тем же текстом с меткой, что ушло (этап 12,
 * L3): ход на него кончился ошибкой (окно отказало), новая сессия чата получает его ещё раз.
 * `null` — сообщений не было: последним словом человека было первое (`request.md`).
 */
export function lastHumanWord(ledger: HumanLedger, stepId: string): Outgoing | null {
  let last: { seq: number; item: Outgoing } | null = null;
  for (const m of Object.values(ledger.messages)) {
    if (m.stepId !== stepId || !ledger.deliveries[m.cmdId]) continue;
    if (last && last.seq > m.seq) continue;
    last = {
      seq: m.seq,
      item: {
        text: marked('Message from the human to this step:', m.text),
        ref: { kind: 'message', id: m.cmdId },
      },
    };
  }
  return last?.item ?? null;
}

/**
 * Строка доставки — после отправки, один раз на ссылку (F26). Напоминание — не доставка слова
 * человека, строки у него нет (его считает `ask-reminder`). Пакет подсказок наблюдателя (`hint`,
 * этап 8 F8) строку получает: она снимает его подсказки в свёртке, и перезапуск их не повторит.
 */
export function recordDelivery(
  task: LiveTask,
  ledger: HumanLedger,
  at: { stepId: string; sessionId: string },
  ref: Outgoing['ref'],
): boolean {
  if (ref.kind === 'reminder' || ledger.deliveries[ref.id]) return false;
  const line = task.append({
    kind: 'message.delivered',
    actor: 'core',
    stepId: at.stepId,
    sessionId: at.sessionId,
    data: { stepId: at.stepId, sessionId: at.sessionId, ref: { kind: ref.kind, id: ref.id } },
  });
  ledger.deliveries[ref.id] = { stepId: at.stepId, seq: line.seq };
  return true;
}

/** Сигнал: сообщение шагу так и не ушло — шаг кончился раньше ближайшей границы хода. */
export const MESSAGE_UNDELIVERED = 'message-undelivered';

/**
 * Сообщения, которые уже не доставить: их шаг в конце машины, строки доставки нет, сигнала о них
 * ещё не было. Команду шагу, который уже кончился, отказ не пускает, но шаг может кончиться в
 * последнем ходе после приёма — слово человека тогда пропало бы молча. Едущее слово (`carry`)
 * пропало, только когда ехать некуда: его единица в конце машины или кончилась задача.
 */
export function undeliveredMessages(ledger: HumanLedger, taskEnded = false): MessageEntry[] {
  const signaled = new Set(
    ledger.signals.filter((s) => s.signal === MESSAGE_UNDELIVERED).map((s) => s.subject),
  );
  return Object.values(ledger.messages)
    .filter((m) => {
      if (ledger.deliveries[m.cmdId] || signaled.has(m.cmdId)) return false;
      const unitId = carriedUnit(ledger, m);
      if (unitId !== null) {
        const unit = ledger.units[unitId];
        return (
          taskEnded || !unit || (UNIT_MACHINE.terminal as readonly string[]).includes(unit.state)
        );
      }
      const step = m.stepId === null ? undefined : ledger.steps[m.stepId];
      return step !== undefined && terminal(step.state);
    })
    .sort((a, b) => a.seq - b.seq);
}

/** Именованный сигнал `warn` на каждое пропавшее сообщение — раз на сообщение (тема — cmdId). */
export function signalUndelivered(task: LiveTask, ledger: HumanLedger, taskEnded = false): number {
  const lost = undeliveredMessages(ledger, taskEnded);
  for (const m of lost) {
    const step = m.stepId === null ? undefined : ledger.steps[m.stepId];
    const unitId = step?.unitId ?? m.carry?.unitId ?? undefined;
    const where =
      m.stepId === null
        ? `unit ${unitId ?? 'unknown'} had no live step`
        : `step ${m.stepId} ended (${step?.state ?? 'unknown'})`;
    task.append({
      kind: 'signal',
      actor: 'core',
      ...(unitId ? { unitId } : {}),
      ...(m.stepId ? { stepId: m.stepId } : {}),
      cause: m.seq,
      data: {
        signal: MESSAGE_UNDELIVERED,
        severity: 'warn',
        subject: m.cmdId,
        detail: m.carry
          ? `${where} and no later step of the unit took the word; the message was not delivered`
          : `${where} before a turn boundary; the message was not delivered`,
      },
    });
  }
  return lost.length;
}
