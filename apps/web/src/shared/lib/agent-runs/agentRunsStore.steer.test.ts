import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const post = vi.fn();
vi.mock('@shared/api/client', () => ({
  apiClient: {
    defaults: { baseURL: '/api' },
    post: (...args: unknown[]) => post(...args),
    get: vi.fn(async () => ({ data: {} })),
  },
}));

import { agentRuns, getRun } from './agentRunsStore';
import { pendingBubbles } from './pendingBubbles';

/**
 * Слово агенту посреди хода (решение владельца 30.09): как в самом Claude Code —
 * сообщение уходит в идущий ход сразу, агент учтёт его на ближайшем шаге, а не
 * после всей работы. Не вышло — очередь, как раньше: ничего не теряется.
 */

/** Поток SSE, который тест держит открытым и закрывает сам. */
function openStream() {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c;
    },
  });
  return {
    response: { ok: true, status: 200, body } as unknown as Response,
    push: (frame: string) => controller.enqueue(encoder.encode(`data: ${frame}\n\n`)),
    close: () => controller.close(),
  };
}

const settle = async (): Promise<void> => {
  for (let i = 0; i < 30; i += 1) await Promise.resolve();
  await new Promise((done) => setTimeout(done, 0));
};

describe('agentRuns — слово агенту на ходу', () => {
  let stream: ReturnType<typeof openStream>;

  beforeEach(() => {
    post.mockReset();
    stream = openStream();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => stream.response),
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('ход идёт — сообщение уходит агенту сразу, в очередь не встаёт', async () => {
    void agentRuns.start({ chatId: 'st-1', prompt: 'первое', projectPath: '/p' });
    stream.push('{"kind":"session","sessionId":"sess-1","model":"m","tools":0,"seq":1}');
    await settle();
    post.mockResolvedValueOnce({ data: { steered: true, runId: 'st-1' } });

    expect(await agentRuns.steer('st-1', { prompt: 'нашёл баг' })).toBe('steered');

    expect(post).toHaveBeenCalledWith(
      '/chat/send',
      expect.objectContaining({
        prompt: 'нашёл баг',
        steer: true,
        sessionId: 'sess-1',
        projectPath: '/p',
      }),
    );
    expect(getRun('st-1').queued).toEqual([]);
    stream.close();
  });

  // Ревью PR #1: ход кончился, пока шёл запрос «на ходу», — слово не должно
  // застрять в очереди уже закончившегося хода: досылается сразу, один раз.
  it('ход кончился во время запроса — слово досылается сразу, один раз', async () => {
    void agentRuns.start({ chatId: 'st-late', prompt: 'первое', projectPath: '/p' });
    stream.push('{"kind":"session","sessionId":"sess-l","model":"m","tools":0,"seq":1}');
    await settle();
    // Только запросы этого чата: прогоны прошлых тестов файла переподключаются через ту же
    // подмену fetch, и в перемешанном порядке (`--sequence.shuffle`) общий счёт ловил их.
    const fetchMock = vi.mocked(fetch);
    const ownCalls = (): number =>
      fetchMock.mock.calls.filter(
        ([url, init]) =>
          String(url).includes('st-late') || String(init?.body ?? '').includes('st-late'),
      ).length;
    const started = ownCalls();
    const first = stream;
    post.mockImplementationOnce(async () => {
      first.push('{"kind":"done","costUsd":0,"durationMs":1,"sessionId":"sess-l","seq":2}');
      first.close();
      await settle();
      throw Object.assign(new Error('409'), { response: { status: 409 } });
    });
    stream = openStream();

    expect(await agentRuns.steer('st-late', { prompt: 'поздно' })).toBe('queued');
    await settle();

    expect(ownCalls() - started).toBe(1);
    expect(getRun('st-late').queued).toEqual([]);
    stream.close();
  });

  // Ф12: запрос «на ходу» под нагрузкой идёт до минуты — всё это время слова не
  // было ни в очереди, ни в ленте.
  it('пока запрос «на ходу» в пути — пузырь «Передаётся…»; ответ его снимает без дубля', async () => {
    void agentRuns.start({ chatId: 'st-wait', prompt: 'первое', projectPath: '/p' });
    stream.push('{"kind":"session","sessionId":"sess-w","model":"m","tools":0,"seq":1}');
    await settle();
    let answer!: (value: { data: { steered: boolean } }) => void;
    post.mockImplementationOnce(() => new Promise((done) => (answer = done)));

    const outcome = agentRuns.steer('st-wait', { prompt: 'нашёл баг' });
    await settle();
    expect(pendingBubbles(getRun('st-wait'))).toEqual([
      expect.objectContaining({ prompt: 'нашёл баг', sending: true }),
    ]);

    // Событие потока пришло раньше ответа — пузырь один, уже «передано».
    stream.push('{"kind":"steer","text":"нашёл баг","at":"2026-10-05T10:00:00.000Z","seq":2}');
    await settle();
    expect(pendingBubbles(getRun('st-wait'))).toEqual([
      expect.objectContaining({ prompt: 'нашёл баг', steered: true }),
    ]);

    answer({ data: { steered: true } });
    expect(await outcome).toBe('steered');
    expect(getRun('st-wait').steering).toBeUndefined();
    expect(pendingBubbles(getRun('st-wait'))).toHaveLength(1);
    stream.close();
  });

  // core-chat-012: чат чужого CLI на ядре. Ядро доставляет слово «на ходу» новым ходом того же
  // прогона; транскрипта такого CLI панель не читает, и слово, убранное по концу прогона, пропадало
  // с экрана, а ответ на него дописывался к прежнему одним текстом.
  it('граница хода (nextTurn): слово уходит в ленту, поток рисует новый ход, по концу оно не пропадает', async () => {
    agentRuns.setActiveId('st-turn');
    void agentRuns.start({ chatId: 'st-turn', prompt: 'ход-41', projectPath: '/p' });
    stream.push(
      '{"kind":"session","sessionId":"sess-t","model":"m","tools":0,"startedAt":1000,"seq":1}',
    );
    stream.push('{"kind":"text","text":"готов","seq":2}');
    // Прошлый ход оставил вызов чтения и открытый вопрос человеку (F-08).
    stream.push('{"kind":"tool","name":"Read","input":{"file_path":"a.ts"},"id":"r1","seq":3}');
    stream.push(
      '{"kind":"tool","name":"AskUserQuestion","input":{"questions":[]},"id":"q1","seq":4}',
    );
    await settle();
    post.mockResolvedValueOnce({ data: { steered: true } });
    expect(await agentRuns.steer('st-turn', { prompt: 'ход-42' })).toBe('steered');
    stream.push('{"kind":"steer","text":"ход-42","at":"2026-11-06T10:00:00.000Z","seq":5}');
    stream.push('{"kind":"nextTurn","prompt":"ход-42","at":5000,"seq":6}');
    await settle();

    const run = getRun('st-turn');
    expect(run.sentFromQueue).toEqual({ id: 'turn-5000', prompt: 'ход-42' });
    expect(pendingBubbles(run)).toEqual([]);
    expect(run.text).toBe('');
    expect(run.turnAt).toBe(5000);
    expect(run.startedAt).toBe(1000);
    // Открытый вопрос переживает границу хода — на него ещё не ответили; чтение ушло с ходом.
    expect(run.tools.map((tool) => tool.id)).toEqual(['q1']);

    stream.push('{"kind":"text","text":"готов","seq":7}');
    await settle();
    expect(getRun('st-turn').text).toBe('готов');
    stream.push('{"kind":"done","costUsd":0,"durationMs":1,"sessionId":"sess-t","seq":8}');
    stream.close();
    await settle();
    // Пузырь потока на экране держит ответ ход-42, а не склейку двух ответов.
    expect(getRun('st-turn').text).toBe('готов');
    agentRuns.setActiveId(undefined);
  });

  // Граница хода (`turnAt`) — свойство одного прогона. Новый прогон того же разговора без сброса
  // унёс бы её до события session: лента считала бы живым ходом то, что уже лежит в истории.
  it('новый прогон того же разговора стартует без границы хода прошлого (turnAt)', async () => {
    const second = openStream();
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValueOnce(stream.response).mockResolvedValue(second.response),
    );
    void agentRuns.start({ chatId: 'st-turn-2', prompt: 'ход-1', projectPath: '/p' });
    stream.push('{"kind":"session","sessionId":"sess-t2","model":"m","tools":0,"seq":1}');
    stream.push('{"kind":"nextTurn","prompt":"ход-2","at":7000,"seq":2}');
    await settle();
    expect(getRun('st-turn-2').turnAt).toBe(7000);
    stream.push('{"kind":"done","costUsd":0,"durationMs":1,"sessionId":"sess-t2","seq":3}');
    stream.close();
    await settle();

    void agentRuns.start({ chatId: 'st-turn-2', prompt: 'ход-3', projectPath: '/p' });

    expect(getRun('st-turn-2').status).toBe('running');
    expect(getRun('st-turn-2').turnAt).toBeUndefined();
    second.close();
    await settle();
  });

  // core-chat-097 (H2): на границе хода поток начинает новый ход, а перечитанная история приходит
  // позже — ответ прошлого хода на это время пропадал с экрана. Прогон помнит его до перечитки.
  it('граница хода уносит ответ прошлого хода с его началом; новый прогон его забывает', async () => {
    const second = openStream();
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValueOnce(stream.response).mockResolvedValue(second.response),
    );
    void agentRuns.start({ chatId: 'st-carry', prompt: 'ход-1', projectPath: '/p' });
    stream.push(
      '{"kind":"session","sessionId":"sess-c","model":"m","tools":0,"startedAt":1000,"seq":1}',
    );
    stream.push('{"kind":"text","text":"ответ-1","seq":2}');
    stream.push('{"kind":"nextTurn","prompt":"ход-2","at":5000,"seq":3}');
    await settle();
    expect(getRun('st-carry').carried).toEqual({ text: 'ответ-1', from: 1000, at: 5000 });
    expect(getRun('st-carry').continuesSession).toBe(false);

    // Следующая граница: начало прошлого хода — прежняя граница, а не старт прогона.
    stream.push('{"kind":"text","text":"ответ-2","seq":4}');
    stream.push('{"kind":"nextTurn","prompt":"ход-3","at":9000,"seq":5}');
    await settle();
    expect(getRun('st-carry').carried).toEqual({ text: 'ответ-2', from: 5000, at: 9000 });

    // Ход без текста и вызовов — переносить нечего, прежний перенос не тянется дальше.
    stream.push('{"kind":"nextTurn","prompt":"ход-4","at":12000,"seq":6}');
    await settle();
    expect(getRun('st-carry').carried).toBeUndefined();

    stream.push('{"kind":"text","text":"ответ-4","seq":7}');
    stream.push('{"kind":"nextTurn","prompt":"ход-5","at":15000,"seq":8}');
    stream.push('{"kind":"done","costUsd":0,"durationMs":1,"sessionId":"sess-c","seq":9}');
    stream.close();
    await settle();
    expect(getRun('st-carry').carried).toEqual({ text: 'ответ-4', from: 12000, at: 15000 });

    void agentRuns.start({ chatId: 'st-carry', prompt: 'ход-6', projectPath: '/p' });
    expect(getRun('st-carry').carried).toBeUndefined();
    // Второй прогон того же разговора продолжает его: черновик вправе стать разговором посреди хода.
    expect(getRun('st-carry').continuesSession).toBe(true);
    second.close();
    await settle();
  });

  // Ревью core-chat-097, находка 3: ход из одних вызовов тоже пропадал на границе до перечитки.
  it('граница хода уносит и вызовы прошлого хода, кроме открытого вопроса', async () => {
    void agentRuns.start({ chatId: 'st-carry-tools', prompt: 'ход-1', projectPath: '/p' });
    stream.push(
      '{"kind":"session","sessionId":"sess-t","model":"m","tools":0,"startedAt":1000,"seq":1}',
    );
    stream.push('{"kind":"tool","name":"Bash","id":"b-1","input":{"command":"ls"},"seq":2}');
    stream.push(
      '{"kind":"tool","name":"AskUserQuestion","id":"q-1","input":{"questions":[]},"seq":3}',
    );
    stream.push('{"kind":"nextTurn","prompt":"ход-2","at":5000,"seq":4}');
    await settle();
    expect(getRun('st-carry-tools').carried).toEqual({
      text: '',
      tools: [{ name: 'Bash', input: '{"command":"ls"}' }],
      from: 1000,
      at: 5000,
    });
    stream.close();
    await settle();
  });

  // Находка 2: ветка (fork) от черновика получает СВОЙ sessionId только событием session; до него
  // в прогоне id исходного разговора, и черновик не вправе стать им посреди хода.
  it('ветка разговора не помечена продолжением: её разговор ещё не известен', async () => {
    void agentRuns.start({
      chatId: 'st-fork',
      prompt: 'правка',
      projectPath: '/p',
      sessionId: 'исходный',
      fork: true,
    });
    expect(getRun('st-fork').sessionId).toBe('исходный');
    expect(getRun('st-fork').continuesSession).toBe(false);
    stream.close();
    await settle();
  });

  // Повторная проверка ревью, N1: метка отправки по часам окна — по ней лента отличает пузыри
  // этого прогона от пузырей прошлых.
  it('прогон помнит метку отправки: переданную, иначе момент старта по часам окна', async () => {
    void agentRuns.start({ chatId: 'st-sent', prompt: 'ход-1', projectPath: '/p', sentAt: 1234 });
    const given = getRun('st-sent').sentAt;
    const before = Date.now();
    void agentRuns.start({ chatId: 'st-sent-2', prompt: 'ход-1', projectPath: '/p' });
    const stamped = getRun('st-sent-2').sentAt;
    const after = Date.now();
    // Поток закрывается до проверок: упавшая проверка не оставляет его открытым до тайм-аута.
    stream.close();
    await settle();
    expect(given).toBe(1234);
    expect(stamped).toBeGreaterThanOrEqual(before);
    expect(stamped).toBeLessThanOrEqual(after);
  });

  it('запрос «на ходу» отказан — «Передаётся…» сменяется очередью', async () => {
    void agentRuns.start({ chatId: 'st-wait-2', prompt: 'первое' });
    await settle();
    let refuse!: (error: Error) => void;
    post.mockImplementationOnce(() => new Promise((_, fail) => (refuse = fail)));

    const outcome = agentRuns.steer('st-wait-2', { prompt: 'поздно' });
    await settle();
    expect(pendingBubbles(getRun('st-wait-2'))[0]).toMatchObject({ sending: true });

    refuse(Object.assign(new Error('busy'), { status: 409 }));
    expect(await outcome).toBe('queued');
    const bubbles = pendingBubbles(getRun('st-wait-2'));
    expect(bubbles).toHaveLength(1);
    expect(bubbles[0]).toMatchObject({ prompt: 'поздно' });
    expect(bubbles[0]?.sending).toBeUndefined();
    stream.close();
  });

  it('событие steer кладёт реплику в ленту хода, конец хода её снимает', async () => {
    void agentRuns.start({ chatId: 'st-2', prompt: 'первое' });
    stream.push('{"kind":"steer","text":"добавь пункт","at":"2026-09-30T10:00:00.000Z","seq":1}');
    // Повтор того же кадра при переподключении — не дубль.
    stream.push('{"kind":"steer","text":"добавь пункт","at":"2026-09-30T10:00:00.000Z","seq":1}');
    await settle();
    expect(getRun('st-2').steered).toEqual([
      { text: 'добавь пункт', at: '2026-09-30T10:00:00.000Z' },
    ]);

    stream.push('{"kind":"done","costUsd":0,"durationMs":1,"sessionId":"s","seq":2}');
    stream.close();
    await settle();
    expect(getRun('st-2').steered).toBeUndefined();
  });

  it('сервер не принял на ходу — сообщение в очереди, ничего не потеряно', async () => {
    void agentRuns.start({ chatId: 'st-3', prompt: 'первое' });
    await settle();
    post.mockRejectedValueOnce(Object.assign(new Error('busy'), { status: 409 }));

    expect(await agentRuns.steer('st-3', { prompt: 'поздно' })).toBe('queued');
    expect(getRun('st-3').queued.map((item) => item.prompt)).toEqual(['поздно']);
    stream.close();
  });

  it('с вложением — сразу в очередь: картинка идёт своим ходом', async () => {
    void agentRuns.start({ chatId: 'st-4', prompt: 'первое' });
    await settle();

    const outcome = await agentRuns.steer('st-4', {
      prompt: 'смотри',
      files: [{ name: 'a.png', base64: 'x' }],
    });

    expect(outcome).toBe('queued');
    expect(post).not.toHaveBeenCalled();
    stream.close();
  });
});
