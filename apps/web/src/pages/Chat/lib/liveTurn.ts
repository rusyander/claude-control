import type { ChatMessage } from '@agentdeck/contracts';
import { keepUnarrived } from './pending';
import { plainTextOf } from './plainTextOf';

/**
 * История без хода, который прямо сейчас рисует поток.
 *
 * Пока прогон идёт, его ход живёт в памяти вкладки и виден сразу. Но CLI пишет
 * транскрипт по строке на каждый шаг, и любая перечитка ленты посреди прогона —
 * по опросу, по фокусу окна, после F5 — приносит те же вызовы ещё раз, уже из
 * истории: один Bash под другим, с двумя бейджами расхода. Поэтому, пока
 * потоковый пузырь на экране, из истории убираем ответы модели, записанные
 * после старта прогона. Реплики человека остаются: свою видно сразу и без
 * потока.
 *
 * Время старта — серверное, из события session: те же часы, что и у
 * транскрипта, а часам телефона доверять нельзя. Старта нет — прогон ещё не
 * дошёл до модели, и его хода в транскрипте быть не может. Допуска нет
 * НАРОЧНО: реестр ставит старт до запуска CLI, так что записи этого прогона
 * всегда строго позже; а запас назад прятал бы ответ предыдущего хода, когда
 * следующий уходит из очереди через доли секунды после него.
 */
export function withoutLiveTurn(
  history: ChatMessage[],
  startedAt: number | undefined,
  streamShown: boolean,
): ChatMessage[] {
  if (!streamShown || startedAt === undefined) return history;
  const kept = history.filter(
    (message) => message.role !== 'assistant' || Date.parse(message.timestamp) < startedAt,
  );
  // Тот же массив, когда убирать нечего: лента прокручивается к низу на смену
  // списка, и новый массив на каждый рендер дёргал бы её впустую.
  return kept.length === history.length ? history : kept;
}

/** Ответ прошлого хода, перенесённый прогоном через границу `nextTurn`: текст и вызовы. */
interface CarriedAnswer {
  text: string;
  tools?: { name: string; input: string; autoPicks?: { question: string; label: string }[] }[];
  from: number;
  at: number;
}

/**
 * Запас по времени для узнавания ответа по тексту: время ответа в истории ядра — стена отправки
 * его хода, и она может лечь чуть раньше старта, по которому прогон считает начало хода.
 */
const TEXT_MATCH_SLACK_MS = 2_000;
const squeeze = (text: string): string => text.toLowerCase().replace(/\s+/g, ' ').trim();
const head = (text: string): string => squeeze(text).slice(0, 80);

/**
 * Записи истории с ответом прошлого хода: ответы модели от начала того хода до границы, и запись
 * с тем же текстом чуть раньше начала. Без окна по времени ответ давнего хода с тем же текстом
 * («готов») снимал бы перенос, пока история ещё старая.
 */
function previousTurnRows(history: ChatMessage[], carried: CarriedAnswer): number[] {
  const said = head(carried.text);
  const rows: number[] = [];
  history.forEach((message, i) => {
    if (message.role !== 'assistant') return;
    const at = Date.parse(message.timestamp);
    const inTurn = at >= carried.from && at < carried.at;
    const sameText =
      said !== '' &&
      at >= carried.from - TEXT_MATCH_SLACK_MS &&
      at < carried.from &&
      head(plainTextOf(message)).startsWith(said);
    if (inTurn || sameText) rows.push(i);
  });
  return rows;
}

/**
 * Записи несут ответ целиком, а не начало. История ядра отдаёт и ещё открытый ответ (свёртка
 * закрывает его в конце), с той же стеной хода: перечитка, пришедшая посреди хода, несёт лишь
 * начало, и с ним вместо целого ответа лента до следующей перечитки показывала обрывок.
 */
function holdsWhole(rows: ChatMessage[], carried: CarriedAnswer): boolean {
  const text = squeeze(rows.map((message) => plainTextOf(message)).join(' '));
  const tools = rows.reduce(
    (sum, message) => sum + message.blocks.filter((block) => block.type === 'tool').length,
    0,
  );
  return text.length >= squeeze(carried.text).length && tools >= (carried.tools?.length ?? 0);
}

/**
 * История уже прочитана после границы: в ней запись со стеной границы или позже (слово, открывшее
 * следующий ход, или его ответы). Свёртка ядра пишет ход за ходом, так что прошлый ответ в такой
 * истории закрыт и записан весь, что бы ни нёс поток: текст длиннее записанного или карточка,
 * которую свёртка не хранит, иначе держали бы перенос вместо записи до следующей отправки.
 */
function readPastBoundary(history: ChatMessage[], carried: CarriedAnswer): boolean {
  return history.some((message) => Date.parse(message.timestamp) >= carried.at);
}

function carriedMessage(answer: CarriedAnswer): ChatMessage {
  return {
    id: `carried-${answer.at}`,
    role: 'assistant',
    blocks: [
      ...(answer.tools ?? []).map((tool) => ({ type: 'tool' as const, ...tool })),
      ...(answer.text.trim() ? [{ type: 'text' as const, text: answer.text }] : []),
    ],
    timestamp: new Date(answer.from).toISOString(),
  };
}

/**
 * Лента целиком: история, оптимистичные пузыри и ответ прошлого хода, пока история его не
 * принесла. На границе хода (`nextTurn`) поток рисует уже новый ход, а перечитка истории
 * приходит позже — без переноса ответ прошлого хода на это время пропадал (core-chat-097). Он
 * встаёт перед словом, открывшим новый ход (`pending-queue-turn-<at>`), — где и стоял бы в
 * истории. Пузыри сверяются с историей здесь же, при рисовании: эффект, что снимает их из
 * состояния, срабатывает после кадра, и слово, уже пришедшее с историей, мелькало дважды.
 * Сверка строгая (`keepUnarrived`, `runFrom` — начало прогона по часам сервера): та же история
 * лежит на экране весь прогон, и сверка по любому прежнему тексту прятала бы свежее слово.
 * Пузыри прошлых прогонов (раньше `sentAt` по часам окна) сверяются общим правилом.
 * Если история принесла лишь начало ответа, перенос встаёт на место этих записей; история,
 * прочитанная после границы, ответ несёт сама — перенос снят.
 */
export function withCarriedAnswer(
  history: ChatMessage[],
  pending: ChatMessage[],
  carried: CarriedAnswer | undefined,
  runFrom?: number,
  sentAt?: number,
): ChatMessage[] {
  const shown = keepUnarrived(pending, history, runFrom, sentAt);
  const rows = carried ? previousTurnRows(history, carried) : [];
  const whole =
    carried !== undefined &&
    (readPastBoundary(history, carried) ||
      (rows.length > 0 &&
        holdsWhole(
          rows.map((i) => history[i]!),
          carried,
        )));
  if (!carried || whole) return shown.length === 0 ? history : [...history, ...shown];
  const message = carriedMessage(carried);
  if (rows.length > 0) {
    // Обрывок ответа в истории — на его месте целый ответ.
    const partial = new Set(rows);
    const rest = history.filter((_, i) => !partial.has(i));
    const place = rows[0]!;
    return [...rest.slice(0, place), message, ...rest.slice(place), ...shown];
  }
  const boundary = shown.findIndex((item) => item.id === `pending-queue-turn-${carried.at}`);
  const cut = boundary >= 0 ? boundary : shown.length;
  return [...history, ...shown.slice(0, cut), message, ...shown.slice(cut)];
}
