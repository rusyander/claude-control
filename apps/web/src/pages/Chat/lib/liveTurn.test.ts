import { describe, it, expect } from 'vitest';
import type { ChatMessage } from '@agentdeck/contracts';
import { withCarriedAnswer, withoutLiveTurn } from './liveTurn';

/**
 * Ход, который рисует поток, в истории не показывается — иначе перечитка ленты
 * посреди прогона удваивает каждый вызов.
 */
const START = Date.parse('2026-09-02T12:00:00.000Z');

function message(role: ChatMessage['role'], offsetMs: number, id: string): ChatMessage {
  return {
    id,
    role,
    blocks: [{ type: 'text', text: id }],
    timestamp: new Date(START + offsetMs).toISOString(),
  };
}

const history = [
  message('user', -60_000, 'old-ask'),
  message('assistant', -50_000, 'old-answer'),
  message('user', 200, 'ask'),
  message('assistant', 3000, 'live-tool'),
  message('assistant', 9000, 'live-text'),
];

describe('withoutLiveTurn', () => {
  it('пока поток на экране, ответы модели после старта скрыты, реплики человека — нет', () => {
    expect(withoutLiveTurn(history, START, true).map((m) => m.id)).toEqual([
      'old-ask',
      'old-answer',
      'ask',
    ]);
  });

  it('потока нет — история целиком, тем же массивом', () => {
    expect(withoutLiveTurn(history, START, false)).toBe(history);
  });

  it('старт неизвестен — прогон до модели не дошёл, скрывать нечего', () => {
    expect(withoutLiveTurn(history, undefined, true)).toBe(history);
  });

  it('ответ, записанный за доли секунды до старта следующего хода, остаётся', () => {
    // Сообщение из очереди уходит сразу за завершением предыдущего: его ответ
    // записан за 50–300 мс до нового старта и обязан остаться на экране.
    const queued = [message('user', -5000, 'ask'), message('assistant', -100, 'answer')];
    expect(withoutLiveTurn(queued, START, true)).toBe(queued);
  });

  it('история разговора не-Claude CLI из ядра: прошлые ответы остаются, ответ идущего хода скрыт', () => {
    // Сервер ставит ответу время отправки ЕГО хода (`sentAt` вида сеанса ядра, волна 3): ответ
    // прошлого хода раньше старта прогона, ответ идущего — не раньше отправки, то есть старта.
    const core = [
      message('user', -120_000, 'ист-1'),
      message('assistant', -120_000, 'готов-1'),
      message('user', -60_000, 'ист-2'),
      message('assistant', -60_000, 'готов-2'),
      message('user', 40, 'ист-3'),
      message('assistant', 40, 'готов-3'),
    ];
    expect(withoutLiveTurn(core, START, true).map((m) => m.id)).toEqual([
      'ист-1',
      'готов-1',
      'ист-2',
      'готов-2',
      'ист-3',
    ]);
  });
});

/**
 * core-chat-097 (H2): на границе хода (`nextTurn`) поток рисует уже новый ход, а история с ответом
 * прошлого приходит перечиткой позже — до неё ответ держит прогон (`carried`).
 */
describe('withCarriedAnswer', () => {
  const FROM = START;
  const AT = START + 20_000;
  const said = (
    id: string,
    text: string,
    offsetMs: number,
    role: ChatMessage['role'] = 'user',
  ) => ({
    id,
    role,
    blocks: [{ type: 'text' as const, text }],
    timestamp: new Date(START + offsetMs).toISOString(),
  });
  const before = [said('u-1', 'ход-1', -60_000), said('a-1', 'готов', -60_000, 'assistant')];
  const pending = [said('p-2', 'ход-2', 100), said(`pending-queue-turn-${AT}`, 'ход-3', 20_100)];
  const carried = { text: 'готов', from: FROM, at: AT };

  it('история ещё без ответа — он стоит между словом своего хода и словом границы', () => {
    expect(withCarriedAnswer(before, pending, carried).map((m) => m.id)).toEqual([
      'u-1',
      'a-1',
      'p-2',
      `carried-${AT}`,
      `pending-queue-turn-${AT}`,
    ]);
    const shown = withCarriedAnswer(before, pending, carried)[3]!;
    expect(shown).toMatchObject({ role: 'assistant', blocks: [{ type: 'text', text: 'готов' }] });
    expect(Date.parse(shown.timestamp)).toBe(FROM);
  });

  it('слова границы среди пузырей нет — ответ встаёт после всех пузырей', () => {
    expect(withCarriedAnswer(before, pending.slice(0, 1), carried).map((m) => m.id)).toEqual([
      'u-1',
      'a-1',
      'p-2',
      `carried-${AT}`,
    ]);
  });

  it('ответ уже в истории (время его хода) — второй раз не встаёт', () => {
    const history = [...before, said('u-2', 'ход-2', 50), said('a-2', 'готов', 50, 'assistant')];
    expect(withCarriedAnswer(history, pending, carried, FROM).map((m) => m.id)).toEqual([
      'u-1',
      'a-1',
      'u-2',
      'a-2',
      `pending-queue-turn-${AT}`,
    ]);
  });

  it('ответ хода записан в истории иначе, чем шёл в потоке, — узнаётся по времени', () => {
    const history = [...before, said('a-2', 'файл записан', 50, 'assistant')];
    expect(withCarriedAnswer(history, [], carried)).toBe(history);
  });

  it('ответ в истории с меткой чуть раньше начала хода — узнаётся по тексту', () => {
    const history = [...before, said('a-2', 'Готов,  целиком', -500, 'assistant')];
    const long = { ...carried, text: 'готов, целиком' };
    expect(withCarriedAnswer(history, [], long)).toBe(history);
  });

  it('такой же текст у ответа давнего хода — не повод снять перенос', () => {
    expect(withCarriedAnswer(before, [], carried).map((m) => m.id)).toEqual([
      'u-1',
      'a-1',
      `carried-${AT}`,
    ]);
  });

  it('пузырь, чья реплика уже в истории, не показывается и на один кадр', () => {
    const history = [...before, said('u-2', 'ход-2', 50)];
    expect(withCarriedAnswer(history, pending, undefined, FROM).map((m) => m.id)).toEqual([
      'u-1',
      'a-1',
      'u-2',
      `pending-queue-turn-${AT}`,
    ]);
  });

  // Ревью core-chat-097, находка 1: история открытого разговора посреди его прогона не
  // перечитывается, и сверка с ней на экране прятала свежее слово до конца прогона.
  it('слово с текстом давней реплики и пузырь с отстающими часами окна — на экране', () => {
    const repeat = said('p-9', 'ход-1', 100);
    const skewed = said('p-10', 'новое', -120_000);
    const word = said(`pending-queue-turn-${AT}`, 'ход-1', 20_100);
    expect(
      withCarriedAnswer(before, [repeat, skewed, word], undefined, FROM).map((m) => m.id),
    ).toEqual(['u-1', 'a-1', 'p-9', 'p-10', `pending-queue-turn-${AT}`]);
  });

  // Находка 3: ход из одних вызовов тоже уходит с границей — карточка вызова не мигает.
  it('ход из одних вызовов переносится карточками и снимается, когда история их принесла', () => {
    const tools = {
      text: '',
      tools: [{ name: 'Bash', input: '{"command":"ls"}' }],
      from: FROM,
      at: AT,
    };
    const shown = withCarriedAnswer(before, [], tools);
    expect(shown.map((m) => m.id)).toEqual(['u-1', 'a-1', `carried-${AT}`]);
    expect(shown[2]!.blocks).toEqual([{ type: 'tool', name: 'Bash', input: '{"command":"ls"}' }]);
    const history = [
      ...before,
      {
        id: 'a-2',
        role: 'assistant' as const,
        blocks: [{ type: 'tool' as const, name: 'Bash', input: '{"command":"ls"}' }],
        timestamp: new Date(START + 50).toISOString(),
      },
    ];
    expect(withCarriedAnswer(history, [], tools)).toBe(history);
  });

  // Находка 4: история ядра отдаёт ещё открытый ответ — начало вместо целого. Перенос целого
  // ответа стоит на его месте, пока перечитка не принесла ответ полностью.
  it('в истории лишь начало ответа — на его месте целый перенесённый ответ', () => {
    const history = [...before, said('u-2', 'ход-2', 50), said('a-2', 'Смотрю', 60, 'assistant')];
    const whole = { ...carried, text: 'Смотрю… всё готово' };
    const shown = withCarriedAnswer(history, [], whole);
    expect(shown.map((m) => m.id)).toEqual(['u-1', 'a-1', 'u-2', `carried-${AT}`]);
    expect(shown[3]!.blocks).toEqual([{ type: 'text', text: 'Смотрю… всё готово' }]);
  });

  it('в истории текст хода, а его вызова ещё нет — на месте текста перенос с карточкой', () => {
    const history = [...before, said('a-2', 'Проверю.', 60, 'assistant')];
    const bash = { name: 'Bash', input: '{"command":"ls"}' };
    const shown = withCarriedAnswer(history, [], { ...carried, text: 'Проверю.', tools: [bash] });
    expect(shown.map((m) => m.id)).toEqual(['u-1', 'a-1', `carried-${AT}`]);
    expect(shown[2]!.blocks).toEqual([
      { type: 'tool', ...bash },
      { type: 'text', text: 'Проверю.' },
    ]);
  });

  // Повторная проверка ревью, N1: черновик без истории — пузырь «ход-1» пережил свой прогон;
  // второй прогон стал разговором посреди хода. Живая проверка видела
  // «U:ход-1 A U:ход-2 A U:ход-3 U:ход-1» весь прогон.
  it('пузырь прошлого прогона уходит, как только история принесла его реплику', () => {
    const history = [...before, said('u-2', 'ход-2', 50), said('a-2', 'готов', 60, 'assistant')];
    const previous = said('p-1', 'ход-1', -59_000);
    const word = said(`pending-queue-turn-${AT}`, 'ход-3', 20_100);
    const shown = withCarriedAnswer(
      history,
      [previous, said('p-2', 'ход-2', 100), word],
      carried,
      FROM,
      START,
    );
    expect(shown.map((m) => m.id)).toEqual(['u-1', 'a-1', 'u-2', 'a-2', word.id]);
  });

  // N2: поток мог нести больше, чем хранит история (текст длиннее, лишняя карточка), — тогда
  // «целиком» не наступало никогда, и перенос стоял вместо записи до следующей отправки.
  it('история дошла до следующего хода — перенос снят, даже если её ответ короче потока', () => {
    const history = [
      ...before,
      said('a-2', 'готов', 60, 'assistant'),
      said('u-3', 'ход-3', 20_000),
    ];
    const longer = {
      ...carried,
      text: 'готов, и ещё строка, которой нет в истории',
      tools: [{ name: 'Bash', input: '{}' }],
    };
    expect(withCarriedAnswer(history, [], longer)).toBe(history);
  });

  it('прогон кончился, история несёт ответы после границы — перенос не стоит и без ответа хода', () => {
    const history = [...before, said('a-3', 'готов', 20_500, 'assistant')];
    expect(withCarriedAnswer(history, [], carried)).toBe(history);
  });

  it('запись раньше границы — история ещё не дошла до следующего хода, перенос держится', () => {
    const history = [...before, said('a-2', 'гот', 60, 'assistant'), said('u-x', 'ход-x', 19_999)];
    expect(withCarriedAnswer(history, [], carried).map((m) => m.id)).toEqual([
      'u-1',
      'a-1',
      `carried-${AT}`,
      'u-x',
    ]);
  });

  it('добавлять нечего — тот же массив истории', () => {
    expect(withCarriedAnswer(before, [], undefined)).toBe(before);
    const history = [...before, said('a-2', 'готов', 10, 'assistant')];
    expect(withCarriedAnswer(history, [], carried)).toBe(history);
  });
});
