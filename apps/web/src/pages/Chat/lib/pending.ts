import type { ChatMessage } from '@agentdeck/contracts';
import { plainTextOf } from './plainTextOf';

/**
 * Какие оптимистичные пузыри ещё нужно показывать.
 *
 * Своя реплика появляется в ленте сразу, до всякого ответа сервера, и живёт до
 * тех пор, пока не приедет транскрипт, в котором она уже есть. Снимать её нужно
 * ровно один раз и наверняка: пузырь, который не сняли, остаётся в ленте
 * навсегда, а следующая отправка добавляет ещё один — именно так лента
 * «переписывала реплики человека вниз» по нескольку раз, хотя в транскрипте
 * никакого дублирования не было.
 *
 * Проверок поэтому две, и вторая существует именно как страховка:
 *
 * 1. По тексту — точная. Работает, пока текст в транскрипте совпадает с тем,
 *    что панель отправила.
 * 2. По времени — грубая. Между пузырём и транскриптом стоит целый CLI со
 *    своими хуками, вложениями и нормализацией, и совпадение текста НЕ
 *    гарантировано. Но если в транскрипте есть запись свежее пузыря, отправка
 *    заведомо дошла: свою реплику CLI пишет в файл раньше всего, что за ней
 *    следует. Значит держать пузырь больше не за чем.
 *
 * Отказ сервера сюда не попадает: там пузырь снимается сразу и по своему id.
 */
export function keepPending(pending: ChatMessage[], history: ChatMessage[]): ChatMessage[] {
  if (pending.length === 0) return pending;

  const texts = new Set(
    history.filter((message) => message.role === 'user').map((message) => plainTextOf(message)),
  );
  const newest = history.reduce(
    (latest, message) => (message.timestamp > latest ? message.timestamp : latest),
    '',
  );

  const kept = pending.filter(
    (message) => !texts.has(plainTextOf(message)) && !(newest !== '' && message.timestamp < newest),
  );

  // Тот же массив, когда снимать нечего: иначе setPending дёргал бы рендер на
  // каждом обновлении транскрипта, а лента при этом прокручивается к низу.
  return kept.length === pending.length ? pending : kept;
}

/** Слово границы хода (`nextTurn`): его стена `at` — та же, которой история метит эту реплику. */
const TURN_BUBBLE = /^pending-queue-turn-(\d+)$/;

/**
 * Пузыри, чьей реплики в истории ещё нет, — строгая сверка, для своего идущего прогона.
 *
 * `keepPending` сверяет с любой историей: текст совпал с ЛЮБОЙ прежней репликой или в истории
 * есть запись новее пузыря по часам окна. Это верно только для истории, прочитанной после
 * отправки. Посреди своего прогона история открытого разговора до его конца не перечитывается
 * (кроме границы хода), и общее правило прятало свежее «да», если «да» уже было в разговоре, или
 * любой пузырь, когда часы окна отстают от сервера, — на весь прогон.
 *
 * Здесь пузырь снимается только записью этой реплики: тот же текст, и запись не раньше начала
 * прогона по часам сервера (`runFrom`; реестр ставит старт до запуска CLI, записи прогона строго
 * позже), а у слова границы хода — не раньше своей стены. Каждая запись снимает один пузырь: два
 * одинаковых слова за прогон — две записи. Начала нет — обычный пузырь держится.
 *
 * Строгость — только для пузырей ЭТОГО прогона. Пузырь прошлого (раньше `sentAt` — отправки
 * прогона по часам окна, тем же, что у пузыря) снимает общее правило `keepPending`: его реплика
 * записана до начала этого прогона, и строгая сверка её не видела — у черновика без истории
 * пузырь «ход-1» висел вторым экземпляром в хвосте ленты весь второй прогон.
 */
export function keepUnarrived(
  pending: ChatMessage[],
  history: ChatMessage[],
  runFrom: number | undefined,
  sentAt?: number,
): ChatMessage[] {
  if (pending.length === 0) return pending;
  const earlier = (message: ChatMessage): boolean =>
    sentAt !== undefined && !TURN_BUBBLE.test(message.id) && Date.parse(message.timestamp) < sentAt;
  const settled = new Set(keepPending(pending.filter(earlier), history));
  const used = new Set<number>();
  const kept = pending.filter((message) => {
    if (earlier(message)) return settled.has(message);
    const wall = TURN_BUBBLE.exec(message.id)?.[1];
    const since = wall === undefined ? runFrom : Number(wall);
    if (since === undefined) return true;
    const text = plainTextOf(message);
    const hit = history.findIndex(
      (entry, i) =>
        !used.has(i) &&
        entry.role === 'user' &&
        Date.parse(entry.timestamp) >= since &&
        plainTextOf(entry) === text,
    );
    if (hit < 0) return true;
    used.add(hit);
    return false;
  });
  return kept.length === pending.length ? pending : kept;
}

/**
 * Чистка состояния пузырей по пришедшей истории: в своём прогоне — строгая сверка
 * (`keepUnarrived`), после него — общее правило со страховкой по времени (`keepPending`), чтобы
 * пузырь с текстом, который CLI записал иначе, не остался в ленте навсегда.
 */
export function cleanPending(
  pending: ChatMessage[],
  history: ChatMessage[],
  run: { running: boolean; runFrom: number | undefined; sentAt?: number },
): ChatMessage[] {
  return run.running
    ? keepUnarrived(pending, history, run.runFrom, run.sentAt)
    : keepPending(pending, history);
}
