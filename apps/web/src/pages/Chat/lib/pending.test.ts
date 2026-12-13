import { describe, it, expect } from 'vitest';
import type { ChatMessage } from '@agentdeck/contracts';
import { cleanPending, keepPending, keepUnarrived } from './pending';

/**
 * Дублирование реплик в ленте, о котором сообщил владелец 1 сентября: свои
 * сообщения показывались внизу по два-три раза, хотя ничего не переотправлялось
 * и в самом транскрипте дублей не было. Каждый стенд ниже — способ, которым
 * пузырь оставался в ленте навсегда.
 */

function bubble(text: string, timestamp: string): ChatMessage {
  return { id: `pending-${timestamp}`, role: 'user', blocks: [{ type: 'text', text }], timestamp };
}

function entry(role: 'user' | 'assistant', text: string, timestamp: string): ChatMessage {
  return { id: `m-${timestamp}`, role, blocks: [{ type: 'text', text }], timestamp };
}

describe('оптимистичные пузыри в ленте', () => {
  it('снимает пузырь, когда та же реплика приехала в транскрипте', () => {
    const kept = keepPending(
      [bubble('сделай A', '2026-09-01T10:00:00.000Z')],
      [entry('user', 'сделай A', '2026-09-01T10:00:01.000Z')],
    );

    expect(kept).toEqual([]);
  });

  it('держит пузырь, пока транскрипт до него не дошёл', () => {
    const kept = keepPending(
      [bubble('сделай A', '2026-09-01T10:00:00.000Z')],
      [entry('assistant', 'старый ответ', '2026-09-01T09:00:00.000Z')],
    );

    expect(kept).toHaveLength(1);
  });

  it('снимает пузырь, чей текст разошёлся с транскриптом: иначе он вечный', () => {
    // Ровно этот случай и копил реплики: между пузырём и файлом стоит CLI со
    // своими хуками, и текст в транскрипте оказывается не байт в байт тем же.
    const kept = keepPending(
      [bubble('сделай A', '2026-09-01T10:00:00.000Z')],
      [
        entry('user', 'контекст\nсделай A', '2026-09-01T10:00:01.000Z'),
        entry('assistant', 'готово', '2026-09-01T10:00:30.000Z'),
      ],
    );

    expect(kept).toEqual([]);
  });

  it('несколько отправок подряд не накапливаются', () => {
    const kept = keepPending(
      [
        bubble('раз', '2026-09-01T10:00:00.000Z'),
        bubble('два', '2026-09-01T10:01:00.000Z'),
        bubble('три', '2026-09-01T10:02:00.000Z'),
      ],
      [entry('assistant', 'ответ на всё', '2026-09-01T10:03:00.000Z')],
    );

    expect(kept).toEqual([]);
  });

  it('свежую отправку не снимает вместе со старыми', () => {
    const kept = keepPending(
      [
        bubble('старое', '2026-09-01T10:00:00.000Z'),
        bubble('только что', '2026-09-01T10:05:00.000Z'),
      ],
      [entry('assistant', 'ответ', '2026-09-01T10:01:00.000Z')],
    );

    expect(kept.map((message) => message.blocks[0])).toEqual([
      { type: 'text', text: 'только что' },
    ]);
  });

  it('возвращает тот же массив, когда снимать нечего: лишний рендер крутит ленту', () => {
    const pending = [bubble('сделай A', '2026-09-01T10:00:00.000Z')];

    expect(keepPending(pending, [])).toBe(pending);
    expect(keepPending([], [entry('user', 'что угодно', '2026-09-01T10:00:00.000Z')])).toEqual([]);
  });
});

/**
 * Посреди своего прогона история открытого разговора не перечитывается до его конца (кроме
 * границы хода), поэтому пузырь снимается только записью ЭТОЙ реплики: не раньше начала прогона
 * по часам сервера, а слово границы хода — не раньше своей стены `at`. Давний такой же текст и
 * часы окна, отстающие от сервера, пузырь не прячут (ревью core-chat-097).
 */
describe('пузыри посреди своего прогона', () => {
  const RUN_FROM = Date.parse('2026-09-01T10:00:00.000Z');
  const old = [
    entry('user', 'да', '2026-09-01T09:59:00.000Z'),
    entry('assistant', 'понял', '2026-09-01T09:59:05.000Z'),
  ];

  it('такой же текст в давней реплике — свежий пузырь на экране', () => {
    const pending = [bubble('да', '2026-09-01T10:00:00.100Z')];
    expect(keepUnarrived(pending, old, RUN_FROM)).toBe(pending);
  });

  it('часы окна отстают от сервера — пузырь не снимается по времени', () => {
    const pending = [bubble('новое', '2026-09-01T09:58:00.000Z')];
    expect(keepUnarrived(pending, old, RUN_FROM)).toBe(pending);
  });

  it('реплика этого прогона пришла — пузырь снят; две одинаковые — снимается одна', () => {
    const history = [...old, entry('user', 'да', '2026-09-01T10:00:00.500Z')];
    const twice = [bubble('да', 'a'), bubble('да', 'b')];
    expect(keepUnarrived(twice, history, RUN_FROM).map((m) => m.timestamp)).toEqual(['b']);
  });

  it('слово границы хода снимается только записью со своей стены', () => {
    const at = Date.parse('2026-09-01T10:00:30.000Z');
    const word = { ...bubble('да', 'x'), id: `pending-queue-turn-${at}` };
    const early = [...old, entry('user', 'да', '2026-09-01T10:00:01.000Z')];
    expect(keepUnarrived([word], early, RUN_FROM)).toEqual([word]);
    const arrived = [...early, entry('user', 'да', '2026-09-01T10:00:30.000Z')];
    expect(keepUnarrived([word], arrived, RUN_FROM)).toEqual([]);
  });

  it('начало прогона неизвестно — обычный пузырь держится', () => {
    const pending = [bubble('да', 'x')];
    const history = [entry('user', 'да', '2026-09-01T10:00:01.000Z')];
    expect(keepUnarrived(pending, history, undefined)).toBe(pending);
  });

  it('чистка состояния: в прогоне — только пришедшие, после него — общее правило', () => {
    const pending = [bubble('да', '2026-09-01T10:00:00.100Z')];
    expect(cleanPending(pending, old, { running: true, runFrom: RUN_FROM })).toBe(pending);
    expect(cleanPending(pending, old, { running: false, runFrom: RUN_FROM })).toEqual([]);
  });
});

/**
 * Ревью core-chat-097, повторная проверка (N1): пузырь ПРОШЛОГО прогона. У черновика истории нет,
 * и пузырь «ход-1» переживает свой прогон; второй прогон становится разговором посреди хода, и
 * пришедшая история несёт «ход-1» со временем ДО начала второго прогона. Строгая сверка его не
 * снимала — «ход-1» висел вторым экземпляром в хвосте ленты весь прогон. Свой ли прогон у пузыря,
 * решают часы окна (`sentAt` — отправка прогона, те же часы, что у пузыря), а не часы сервера.
 */
describe('пузыри прошлых прогонов посреди нового', () => {
  const RUN_FROM = Date.parse('2026-09-01T10:00:00.000Z');
  /** Отправка второго прогона по часам окна — те отстают от сервера на две минуты. */
  const SENT = Date.parse('2026-09-01T09:58:00.000Z');
  const history = [
    entry('user', 'ход-1', '2026-09-01T09:59:00.000Z'),
    entry('assistant', 'готов', '2026-09-01T09:59:05.000Z'),
    entry('user', 'да', '2026-09-01T09:59:10.000Z'),
    entry('assistant', 'понял', '2026-09-01T09:59:15.000Z'),
  ];
  const previous = bubble('ход-1', '2026-09-01T09:57:00.000Z');

  it('реплика прошлого прогона в истории — его пузырь снят, хоть она и раньше начала этого', () => {
    const current = bubble('ход-2', '2026-09-01T09:58:00.000Z');
    expect(keepUnarrived([previous, current], history, RUN_FROM, SENT)).toEqual([current]);
  });

  it('пузыри этого прогона по-прежнему строгие: давнее «да» и отстающие часы их не снимают', () => {
    const repeat = bubble('да', '2026-09-01T09:58:00.001Z');
    const fresh = bubble('новое', '2026-09-01T09:58:01.000Z');
    const pending = [repeat, fresh];
    expect(keepUnarrived(pending, history, RUN_FROM, SENT)).toBe(pending);
  });

  it('реплику прошлого прогона CLI записал иначе — снимает страховка по времени', () => {
    const rewritten = bubble('ход-1 с вложением', '2026-09-01T09:57:00.000Z');
    expect(keepUnarrived([rewritten], history, RUN_FROM, SENT)).toEqual([]);
  });

  it('история ещё без реплики прошлого прогона — его пузырь держится', () => {
    const early = [entry('user', 'давнее', '2026-09-01T09:50:00.000Z')];
    expect(keepUnarrived([previous], early, RUN_FROM, SENT)).toEqual([previous]);
  });

  it('слово границы хода строгое и в прошлом прогоне — снимается только записью со стены', () => {
    const at = Date.parse('2026-09-01T09:59:10.000Z');
    const word = { ...bubble('да', '2026-09-01T09:57:30.000Z'), id: `pending-queue-turn-${at}` };
    expect(keepUnarrived([word], history, RUN_FROM, SENT)).toEqual([]);
    const later = { ...word, id: `pending-queue-turn-${at + 1}` };
    expect(keepUnarrived([later], history, RUN_FROM, SENT)).toEqual([later]);
  });

  it('чистка состояния в прогоне снимает пузырь прошлого прогона', () => {
    const current = bubble('ход-2', '2026-09-01T09:58:00.000Z');
    expect(
      cleanPending([previous, current], history, {
        running: true,
        runFrom: RUN_FROM,
        sentAt: SENT,
      }),
    ).toEqual([current]);
  });
});
