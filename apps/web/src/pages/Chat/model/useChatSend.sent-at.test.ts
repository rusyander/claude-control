import { describe, expect, it, vi } from 'vitest';
import type { ChatMessage } from '@agentdeck/contracts';

// React не поднимается (окружение node): хук вызывается один раз, эффекты не нужны — проверяется
// только то, что отправка кладёт в ленту и в прогон.
vi.mock('react', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react')>()),
  useState: (initial: unknown) => [
    typeof initial === 'function' ? (initial as () => unknown)() : initial,
    () => {},
  ],
  useRef: (initial: unknown) => ({ current: initial }),
  useEffect: () => {},
}));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@shared/lib/toast', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
const start = vi.fn(async (_input: { sentAt?: number }) => ({ ok: true as const }));
vi.mock('@shared/lib/agent-runs', () => ({ agentRuns: { start: (input: never) => start(input) } }));

import { useChatSend } from './useChatSend';

/**
 * Повторная проверка ревью core-chat-097, N1: свой ли прогон у пузыря, лента решает по часам
 * окна — пузырь отправки и её прогон несут ОДНУ метку `sentAt`. Пузыри раньше неё — прошлых
 * прогонов, и их снимает общее правило, а не строгая сверка этого прогона.
 */
describe('useChatSend — пузырь и прогон с одной меткой отправки', () => {
  it('время пузыря — та же метка, что ушла в прогон', async () => {
    let pending: ChatMessage[] = [];
    const api = useChatSend({
      chatId: 'c-1',
      activeChatId: 'c-1',
      isRunning: false,
      draft: { get: () => '', set: () => {} } as never,
      setDraftId: () => {},
      setPending: (next) => {
        pending = typeof next === 'function' ? next(pending) : next;
      },
      allowEdits: false,
      model: '',
      effort: '',
    });

    expect(await api.dispatch('ход-1', [])).toBe(true);

    const sentAt = start.mock.calls[0]![0].sentAt;
    expect(typeof sentAt).toBe('number');
    expect(pending).toHaveLength(1);
    expect(pending[0]!.timestamp).toBe(new Date(sentAt!).toISOString());
    expect(pending[0]!.id).toBe(`pending-${sentAt}`);
  });
});
