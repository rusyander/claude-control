import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Подтверждение доставки (15.1 ack): отправка с телефона, ответ на которую потерян или
 * которая не дошла. Подменены только граница сети (`expo/fetch`, `api`), хранилище и часы;
 * стор, транспорт и очередь — настоящие, как в `lifecycle.sync.test.ts`.
 */

const storage = new Map<string, string>();
const fetchMock = vi.fn();
const apiGet = vi.fn();
const apiPost = vi.fn();

vi.mock('react-native', () => ({
  AppState: { currentState: 'active', addEventListener: vi.fn() },
}));
vi.mock('expo/fetch', () => ({
  fetch: (...args: unknown[]) => fetchMock(...args),
}));
vi.mock('@react-native-async-storage/async-storage', () => ({
  default: {
    getItem: async (key: string) => storage.get(key) ?? null,
    setItem: async (key: string, value: string) => void storage.set(key, value),
    removeItem: async (key: string) => void storage.delete(key),
  },
}));
vi.mock('../notifyLocally', () => ({
  notifyLocally: vi.fn(async () => undefined),
}));
vi.mock('../../api/connection', () => ({ isConfigured: () => true }));
vi.mock('../../api/client', () => ({
  api: {
    get: (...args: unknown[]) => apiGet(...args),
    post: (...args: unknown[]) => apiPost(...args),
  },
  apiUrl: (path: string) => `http://panel${path}`,
}));
vi.mock('../../api/authHeaders', () => ({
  authHeaders: () => ({}),
}));
vi.mock('../../api/signing/keyStore', () => ({
  loadKey: async () => undefined,
  freshNonce: () => 'nonce',
}));
vi.mock('../../config/i18n', () => ({
  dict: () => ({
    api: { tokenRejected: 'token rejected' },
    chat: { permissionLost: 'permission lost' },
    run: {
      serverUnreachable: 'unreachable',
      connectionLost: 'connection lost',
      reconnecting: 'reconnecting',
      finished: 'finished',
      failed: 'failed',
      homeChat: 'home',
      answered: (status: number) => `answered ${status}`,
      notSent: {
        busy: 'busy',
        files: () => 'files',
        workspaceMissing: () => 'workspace missing',
        other: (message: string) => `not sent: ${message}`,
      },
    },
  }),
}));

import { resumeActive, send } from './lifecycle';
import { queuedLabel } from './queuedLabel';
import { runs, getRun, lastSeqs, controllers } from './store';

function sseStream() {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c;
    },
  });
  return {
    response: { ok: true, status: 200, body } as unknown as Response,
    push(event: Record<string, unknown>) {
      controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
    },
    close() {
      controller.close();
    },
  };
}

const flush = async (): Promise<void> => {
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
};
const settleIo = (): Promise<void> => new Promise((done) => setTimeout(done, 20));
const bodyOf = (call: number): Record<string, unknown> =>
  JSON.parse((fetchMock.mock.calls[call]?.[1] as { body: string }).body) as Record<string, unknown>;
const storedQueue = (key: string): { items: Record<string, unknown>[] } | undefined => {
  const raw = storage.get(`agentdeck:chat-queue:${key}`);
  return raw ? (JSON.parse(raw) as { items: Record<string, unknown>[] }) : undefined;
};

beforeEach(() => {
  runs.clear();
  lastSeqs.clear();
  controllers.clear();
  storage.clear();
  fetchMock.mockReset();
  apiGet.mockReset();
  apiPost.mockReset();
});

describe('отправка не дошла: сообщение в исходящих, а не только в памяти экрана', () => {
  it('сообщение лежит в сохранённой очереди с меткой и пометкой «не дошло»', async () => {
    fetchMock.mockRejectedValueOnce(new TypeError('Network request failed'));
    const outcome = await send({ chatId: 'c1', prompt: 'привет' });
    await settleIo();

    // Поле ввода по-прежнему не очищается: отказ называется отказом.
    expect(outcome.ok).toBe(false);
    const clientId = bodyOf(0).clientId;
    expect(getRun('c1').queued).toEqual([
      expect.objectContaining({ prompt: 'привет', clientId, undelivered: true }),
    ]);
    expect(storedQueue('c1')?.items[0]).toMatchObject({ prompt: 'привет', clientId });
  });

  it('панель снова отвечает — сообщение уходит само, с той же меткой, один раз', async () => {
    fetchMock.mockRejectedValueOnce(new TypeError('Network request failed'));
    await send({ chatId: 'c1', prompt: 'привет' });
    await settleIo();
    const clientId = bodyOf(0).clientId;

    const stream = sseStream();
    fetchMock.mockResolvedValueOnce(stream.response);
    apiGet.mockResolvedValue([]);
    await resumeActive();
    await settleIo();

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(bodyOf(1)).toMatchObject({ prompt: 'привет', clientId, automatic: true });
    expect(getRun('c1').queued).toEqual([]);
    expect(storedQueue('c1')).toBeUndefined();
    stream.push({ kind: 'done', costUsd: 0, durationMs: 1, sessionId: 'c1', seq: 1 });
    stream.close();
    await flush();
  });

  it('человек нажал «Отправить» сам — исходящие не шлют то же слово вторым запросом', async () => {
    fetchMock.mockRejectedValueOnce(new TypeError('Network request failed'));
    await send({ chatId: 'c1', prompt: 'привет' });
    await settleIo();
    const clientId = bodyOf(0).clientId;

    const stream = sseStream();
    fetchMock.mockResolvedValueOnce(stream.response);
    await send({ chatId: 'c1', prompt: 'привет' });
    await settleIo();

    expect(bodyOf(1).clientId).toBe(clientId);
    expect(getRun('c1').queued).toEqual([]);
    expect(storedQueue('c1')).toBeUndefined();
    stream.push({ kind: 'done', costUsd: 0, durationMs: 1, sessionId: 'c1', seq: 1 });
    stream.close();
    await flush();
    await settleIo();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe('слово на ходу после потерянного ответа', () => {
  it('первая отправка могла дойти (ход подхвачен опросом): то же слово на ходу — с прежней меткой', async () => {
    fetchMock.mockRejectedValueOnce(new TypeError('Network request failed'));
    await send({ chatId: 'c1', prompt: 'привет' });
    await settleIo();
    const clientId = bodyOf(0).clientId;

    // Запрос всё же дошёл: панель ведёт ход под этим ключом, телефон подхватывает его.
    const adopted = sseStream();
    fetchMock.mockResolvedValueOnce(adopted.response);
    apiGet.mockResolvedValueOnce([{ chatId: 'c1', seq: 0, startedAt: 300 }]);
    await resumeActive();
    await flush();
    expect(getRun('c1').status).toBe('running');

    apiPost.mockResolvedValueOnce({ steered: true, duplicate: true });
    const outcome = await send({ chatId: 'c1', prompt: 'привет' });

    expect(outcome).toEqual({ ok: true });
    const steerBody = apiPost.mock.calls[0]?.[1] as { steer?: boolean; clientId?: string };
    expect(steerBody.steer).toBe(true);
    expect(steerBody.clientId).toBe(clientId);
    // Исходящие с той же меткой снимаются: слово не уйдёт ещё раз по концу хода.
    expect(getRun('c1').queued).toEqual([]);
    adopted.close();
    await flush();
  });

  it('другой текст — своя метка, исходящее прежнего сообщения не трогается', async () => {
    fetchMock.mockRejectedValueOnce(new TypeError('Network request failed'));
    await send({ chatId: 'c1', prompt: 'привет' });
    await settleIo();
    const clientId = bodyOf(0).clientId;

    const adopted = sseStream();
    fetchMock.mockResolvedValueOnce(adopted.response);
    apiGet.mockResolvedValueOnce([{ chatId: 'c1', seq: 0, startedAt: 300 }]);
    await resumeActive();
    await flush();

    apiPost.mockResolvedValueOnce({ steered: true });
    await send({ chatId: 'c1', prompt: 'совсем другое' });
    const steerBody = apiPost.mock.calls[0]?.[1] as { clientId?: string };
    expect(steerBody.clientId).toMatch(/^steer-/);
    expect(steerBody.clientId).not.toBe(clientId);
    expect(getRun('c1').queued.map((item) => item.clientId)).toEqual([clientId]);
    adopted.close();
    await flush();
  });
});

describe('подпись строки очереди', () => {
  const t = {
    chat: { queued: (prompt: string) => `В очереди: ${prompt} ✕` },
    delivery: { queuedUndelivered: (prompt: string) => `Не дошло: ${prompt} ✕` },
  };
  it('обычное ожидание конца хода и «не дошло» читаются по-разному', () => {
    expect(queuedLabel(t, { prompt: 'вот' })).toBe('В очереди: вот ✕');
    expect(queuedLabel(t, { prompt: 'вот', undelivered: true })).toBe('Не дошло: вот ✕');
  });
});
