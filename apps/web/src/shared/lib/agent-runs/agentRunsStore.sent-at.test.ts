import { describe, it, expect, afterEach, vi } from 'vitest';

const get = vi.fn(async (): Promise<unknown> => ({ data: { messages: [] } }));
vi.mock('@shared/api/client', () => ({
  apiClient: {
    defaults: { baseURL: '/api' },
    post: vi.fn(async () => ({ data: {} })),
    get: () => get(),
  },
}));

import { agentRuns, getRun } from './agentRunsStore';

/**
 * Метка отправки прогона (`sentAt`) решает, чей пузырь строгий: пузырь не раньше метки — реплика
 * этого прогона, его снимает только запись не раньше старта прогона; пузырь раньше — прошлого
 * прогона, его снимает общее правило по тексту. Повтор той же реплики — то же сообщение и тот же
 * пузырь: метка остаётся прежней, иначе свой пузырь попал бы под общее правило и прятался бы за
 * давним совпадением текста. Новая реплика («продолжай») — своя метка.
 */

const START = Date.parse('2026-11-20T10:00:00.000Z');

/** Каждый запуск получает свой поток: сессия, затем неповторяемая ошибка — авто-повтора нет. */
function failingStream(): Response {
  const frames = [
    `{"kind":"session","sessionId":"sess-1","model":"m","tools":0,"startedAt":${START},"seq":1}`,
    '{"kind":"error","message":"упал","retriable":false,"seq":2}',
  ];
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      const encoder = new TextEncoder();
      for (const frame of frames) controller.enqueue(encoder.encode(`data: ${frame}\n\n`));
      controller.close();
    },
  });
  return { ok: true, status: 200, body } as unknown as Response;
}

const settle = async (): Promise<void> => {
  for (let i = 0; i < 30; i += 1) await Promise.resolve();
  await new Promise((done) => setTimeout(done, 0));
};

async function failedRun(chatId: string): Promise<void> {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => failingStream()),
  );
  void agentRuns.start({ chatId, prompt: 'собери отчёт', projectPath: '/p', sentAt: 1234 });
  await settle();
}

describe('agentRuns — метка отправки при повторе и «Продолжить»', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    get.mockClear();
  });

  it('«Повторить» — та же реплика и тот же пузырь: метка отправки прежняя', async () => {
    await failedRun('sa-retry');
    expect(getRun('sa-retry').status).toBe('error');

    await agentRuns.retry('sa-retry');
    await settle();

    expect(getRun('sa-retry').lastPrompt).toBe('собери отчёт');
    expect(getRun('sa-retry').sentAt).toBe(1234);
  });

  it('авто-повтор, реплики в транскрипте нет — задача заново, метка прежняя', async () => {
    await failedRun('sa-auto-same');
    get.mockResolvedValueOnce({ data: { messages: [] } });

    await agentRuns.retry('sa-auto-same', { auto: true });
    await settle();

    expect(getRun('sa-auto-same').lastPrompt).toBe('собери отчёт');
    expect(getRun('sa-auto-same').sentAt).toBe(1234);
  });

  it('авто-повтор, реплика уже в транскрипте — уходит «продолжай», метка новая', async () => {
    await failedRun('sa-auto-cont');
    get.mockResolvedValueOnce({
      data: { messages: [{ role: 'user', timestamp: new Date(START + 300).toISOString() }] },
    });
    const before = Date.now();

    await agentRuns.retry('sa-auto-cont', { auto: true });
    await settle();

    expect(getRun('sa-auto-cont').lastPrompt).not.toBe('собери отчёт');
    expect(getRun('sa-auto-cont').sentAt).toBeGreaterThanOrEqual(before);
  });

  it('«Продолжить» — новая реплика без пузыря прошлой: метка новая', async () => {
    await failedRun('sa-continue');
    const before = Date.now();

    agentRuns.continue('sa-continue', 'продолжай');
    await settle();

    expect(getRun('sa-continue').lastPrompt).toBe('продолжай');
    expect(getRun('sa-continue').sentAt).toBeGreaterThanOrEqual(before);
  });
});
