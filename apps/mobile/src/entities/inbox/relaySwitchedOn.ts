import type { OutsideRelayState } from '@agentdeck/contracts/chat-inbox';

/**
 * Переключатель пересылки, как его поставил человек. `enabled` сервера — уже
 * обещание доставки (выключено и когда бот ответов отказал), поэтому показывать
 * надо `switchedOn`; сервер старше его не шлёт — тогда, как раньше, `enabled`.
 */
export function relaySwitchedOn(state: OutsideRelayState): boolean {
  return (state as Partial<OutsideRelayState>).switchedOn ?? state.enabled;
}
