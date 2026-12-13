import { describe, expect, it } from 'vitest';
import type { OutsideRelayState } from '@agentdeck/contracts/chat-inbox';
import { relaySwitchedOn } from './relaySwitchedOn';

const base = { installed: true, shortTimeout: false, command: 'node hook.mjs' };

describe('переключатель пересылки на телефоне', () => {
  it('бот ответов отказал (enabled false), человек включил — показано «включено»', () => {
    expect(relaySwitchedOn({ ...base, enabled: false, switchedOn: true })).toBe(true);
  });

  it('человек выключил — «выключено»', () => {
    expect(relaySwitchedOn({ ...base, enabled: false, switchedOn: false })).toBe(false);
  });

  it('сервер старше без switchedOn — читается enabled, как раньше', () => {
    const old = { ...base, enabled: true } as unknown as OutsideRelayState;
    expect(relaySwitchedOn(old)).toBe(true);
  });
});
