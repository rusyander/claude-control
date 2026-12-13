import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Ответ на вопрос ядра с телефона и потерянный ответ панели (15.1 ack): ядро узнаёт повтор
 * по `cmdId` и отвечает прежним исходом; повтор с новым номером для уже отвеченного вопроса
 * — отказ `already-answered`, хотя первая попытка дошла. Подменена граница: сеть панели
 * (`api`), ключ и подпись; номера команд и ход отправки — настоящие.
 */

const post = vi.fn();

vi.mock('react', () => ({ useEffect: vi.fn(), useState: vi.fn() }));
vi.mock('@tanstack/react-query', () => ({ useQuery: vi.fn() }));
vi.mock('expo/fetch', () => ({ fetch: vi.fn() }));
vi.mock('expo-crypto', () => ({
  getRandomBytes: () => Uint8Array.from({ length: 10 }, () => Math.floor(Math.random() * 256)),
}));
vi.mock('../../shared/api/client', () => ({
  api: { post: (...args: unknown[]) => post(...args), get: vi.fn() },
  apiUrl: (path: string) => path,
}));
vi.mock('../../shared/api/authHeaders', () => ({ authHeaders: () => ({}) }));
vi.mock('../../shared/api/connection', () => ({
  activePanel: () => ({ machineId: 'machine-1' }),
  currentConnection: () => ({}),
}));
vi.mock('../../shared/api/signing/keyStore', () => ({
  loadKey: async () => ({ id: 'key' }),
  freshNonce: () => `nonce-${Math.random()}`,
}));
vi.mock('../../shared/api/signing/coreCommand', () => ({
  signedCoreCommand: (input: { command: Record<string, unknown>; nonce: string }) => ({
    ...input.command,
    proof: { nonce: input.nonce },
  }),
}));

import { sendCoreCommands } from './api';
import { forgetPendingCmds } from './pendingCmdIds';
import type { CoreCommandDraft } from './model';

const answer = (askId: string, text = 'да'): CoreCommandDraft => ({
  kind: 'answer',
  target: { taskId: 'task-1' },
  fields: { askId, answer: text },
});
const sentCmdIds = (): string[] =>
  post.mock.calls.map((call) => (call[1] as { cmdId: string }).cmdId);

beforeEach(() => {
  post.mockReset();
  forgetPendingCmds();
});

describe('команда ядру после потерянного ответа', () => {
  it('сеть оборвалась до ответа — повтор той же команды идёт с прежним cmdId', async () => {
    post.mockRejectedValueOnce(Object.assign(new Error('unreachable'), { status: 0 }));
    expect(await sendCoreCommands([answer('ask-1')])).toMatchObject({ ok: false });

    post.mockResolvedValueOnce({ status: 'applied' });
    expect(await sendCoreCommands([answer('ask-1')])).toEqual({ ok: true, code: 'applied' });

    const [first, second] = sentCmdIds();
    expect(second).toBe(first);
    // Подпись у повтора своя: ядро не примет чужой nonce за свой.
    const nonces = post.mock.calls.map(
      (call) => (call[1] as { proof: { nonce: string } }).proof.nonce,
    );
    expect(nonces[1]).not.toBe(nonces[0]);
  });

  it('применено — следующая такая же команда уже новая, с новым cmdId', async () => {
    post.mockResolvedValue({ status: 'applied' });
    await sendCoreCommands([answer('ask-1')]);
    await sendCoreCommands([answer('ask-1')]);
    const [first, second] = sentCmdIds();
    expect(second).not.toBe(first);
  });

  it('отказ ядра закрывает номер: исправленный повтор не упирается в прежний отказ', async () => {
    post.mockResolvedValueOnce({ status: 'rejected', code: 'signature-invalid' });
    expect(await sendCoreCommands([answer('ask-1')])).toEqual({
      ok: false,
      code: 'signature-invalid',
    });
    post.mockResolvedValueOnce({ status: 'applied' });
    await sendCoreCommands([answer('ask-1')]);
    const [first, second] = sentCmdIds();
    expect(second).not.toBe(first);
  });

  it('другой вопрос или другой ответ — другая команда, свой номер', async () => {
    post.mockRejectedValue(Object.assign(new Error('unreachable'), { status: 0 }));
    await sendCoreCommands([answer('ask-1')]);
    await sendCoreCommands([answer('ask-2')]);
    await sendCoreCommands([answer('ask-1', 'нет')]);
    expect(new Set(sentCmdIds()).size).toBe(3);
  });
});
